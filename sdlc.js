const { createMistakeMemory } = require("./mistakeMemory")
const { randomUUID, timingSafeEqual, createHash } = require("node:crypto")
const { EventEmitter } = require("node:events")
const { step, text, ArtifactError } = require("./sdlcStages")
const defaultRunner = require("./sdlcRunner")
const log = require("./log")

const roles = {
  INTAKE:"product_owner", RESOLVING_CLARIFICATION:"product_owner", RESEARCHING:"research", PLANNING:"planner", PLAN_REVISION:"planner", PLAN_DEBUGGING:"plan_debugger",
  REQUIREMENT_CLARIFICATION:"product_owner", WAITING_FOR_PRODUCT_OWNER:"product_owner", WAITING_FOR_USER_APPROVAL:"approval",
  DEVELOPMENT_READY:"developer", DEVELOPING:"developer", DEVELOPER_BLOCKED:"product_owner", QA_TESTING:"qa", QA_FAILED:"qa",
  FIXING_DEFECTS:"developer", CODE_REVIEW:"code_review", IMPLEMENTATION_APPROVAL:"approval", RELEASE_READY:"release",
  WAITING_FOR_RELEASE_APPROVAL:"approval", RELEASING:"release", RELEASE_VERIFICATION:"release"
}
const gates = { WAITING_FOR_USER_APPROVAL:"approvePlan", IMPLEMENTATION_APPROVAL:"approveImplementation", WAITING_FOR_RELEASE_APPROVAL:"authorizeRelease" }
const waiting = new Set([...Object.keys(gates), "REQUIREMENT_CLARIFICATION", "DEVELOPER_BLOCKED", "COMPLETED", "CANCELLED"])
const terminal = new Set(["COMPLETED","CANCELLED"])
const routes = {
  REQUIREMENT_CLARIFICATION:["RESOLVING_CLARIFICATION"], RESOLVING_CLARIFICATION:["RESEARCHING","REQUIREMENT_CLARIFICATION"],
  INTAKE:["RESEARCHING","REQUIREMENT_CLARIFICATION"], RESEARCHING:["PLANNING"], PLANNING:["PLAN_DEBUGGING"], PLAN_REVISION:["PLAN_DEBUGGING"],
  PLAN_DEBUGGING:["REQUIREMENT_CLARIFICATION","PLAN_REVISION","WAITING_FOR_PRODUCT_OWNER"], WAITING_FOR_PRODUCT_OWNER:["WAITING_FOR_USER_APPROVAL","REQUIREMENT_CLARIFICATION"],
  WAITING_FOR_USER_APPROVAL:["DEVELOPMENT_READY"], DEVELOPMENT_READY:["DEVELOPING"], DEVELOPING:["QA_TESTING","DEVELOPER_BLOCKED"],
  QA_TESTING:["QA_FAILED","CODE_REVIEW"], QA_FAILED:["FIXING_DEFECTS","CODE_REVIEW"], FIXING_DEFECTS:["QA_TESTING","DEVELOPER_BLOCKED","CODE_REVIEW"],
  CODE_REVIEW:["FIXING_DEFECTS","DEVELOPER_BLOCKED","IMPLEMENTATION_APPROVAL"], IMPLEMENTATION_APPROVAL:["RELEASE_READY"],
  RELEASE_READY:["WAITING_FOR_RELEASE_APPROVAL"], WAITING_FOR_RELEASE_APPROVAL:["RELEASING"], RELEASING:["RELEASE_VERIFICATION"],
  RELEASE_VERIFICATION:["COMPLETED"]
}
function problem(message, status = 409) { return Object.assign(new Error(message), { status }) }
function authorized(token) {
  if (!process.env.SDLC_APPROVAL_TOKEN) throw problem("Set SDLC_APPROVAL_TOKEN in the backend environment to enable human approvals.", 403)
  const digest = value => createHash("sha256").update(value).digest()
  if (!token || !timingSafeEqual(digest(token),digest(process.env.SDLC_APPROVAL_TOKEN))) throw problem("Enter the authorized operator token.", 403)
}
function createLifecycle(db, providers, runner = defaultRunner) {
  db.exec(`CREATE TABLE IF NOT EXISTS sdlc_runs(id TEXT PRIMARY KEY, project TEXT NOT NULL, request TEXT NOT NULL,
    state TEXT NOT NULL, version INTEGER NOT NULL, revision INTEGER NOT NULL, error TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS sdlc_intakes(project TEXT, dispatch TEXT, run TEXT NOT NULL, PRIMARY KEY(project,dispatch));
    CREATE INDEX IF NOT EXISTS sdlc_project ON sdlc_runs(project);
    CREATE TABLE IF NOT EXISTS sdlc_events(run TEXT NOT NULL, revision INTEGER NOT NULL, version INTEGER NOT NULL,
    previous TEXT, state TEXT NOT NULL, actor TEXT NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL, artifact TEXT NOT NULL,
    PRIMARY KEY(run,revision));
    CREATE TRIGGER IF NOT EXISTS immutable_sdlc_update BEFORE UPDATE ON sdlc_events BEGIN SELECT RAISE(ABORT,'Immutable SDLC artifact'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_sdlc_delete BEFORE DELETE ON sdlc_events BEGIN SELECT RAISE(ABORT,'Immutable SDLC artifact'); END;`)
  const memory = createMistakeMemory(db)
  const notifications = new EventEmitter()
  const milestones = new Set(["PRODUCT_REQUIREMENTS","RESEARCH_REPORT","PLAN","PLAN_DEBUG","PRODUCT_REVIEW","IMPLEMENTATION","QA_REPORT","CODE_REVIEW","RELEASE_PACKAGE","DEPLOYMENT","HEALTH_VERIFIED","FINAL_REPORT"])
  function onToolResult(project, listener) {
    notifications.on("project:" + project, listener)
    return () => notifications.off("project:" + project, listener)
  }
  const active = new Map()
  const progress = new Map()
  const one = db.prepare("SELECT * FROM sdlc_runs WHERE id=? AND project=?")
  const rows = db.prepare("SELECT * FROM sdlc_events WHERE run=? ORDER BY revision")
  const insert = db.prepare("INSERT INTO sdlc_events VALUES(?,?,?,?,?,?,?,?,?)")
  function history(id) { return rows.all(id).map(e => ({...e, artifact: JSON.parse(e.artifact)})) }
  const latestQuestions = db.prepare("SELECT previous,artifact FROM sdlc_events WHERE run=? AND version=? AND type='QUESTIONS' ORDER BY revision DESC LIMIT 1")
  function summary(run) {
    const needsAnswers = ["REQUIREMENT_CLARIFICATION","DEVELOPER_BLOCKED"].includes(run.state)
    const pending = needsAnswers && latestQuestions.get(run.id, run.version)
    const questions = pending ? JSON.parse(pending.artifact).questions : []
    const status = run.error ? "failed" : run.state === "COMPLETED" ? "done" : run.state === "CANCELLED" ? "cancelled" :
      needsAnswers || Object.hasOwn(gates,run.state) ? "awaiting_input" : "running"
    return { ...run, agent: roles[run.state] || "report", elapsed: progress.get(run.id)?.seconds || 0,
      status, questions, requiredAction: run.error ? "retry" : needsAnswers ? "answer" : gates[run.state] || null,
      canContinue: run.state === "REQUIREMENT_CLARIFICATION" && pending.previous !== "RESOLVING_CLARIFICATION" && !run.error }
  }
  function list(project) {
    return db.prepare("SELECT * FROM sdlc_runs WHERE project=? ORDER BY rowid DESC").all(project).map(summary)
  }
  function statusFor(project,id) {
    const run = one.get(id,project)
    if (!run) throw problem("Software task not found in this project.",404)
    return summary(run)
  }
  function read(project,id) {
    return { ...statusFor(project,id), events:history(id) }
  }
  function tx(fn) {
    db.exec("BEGIN IMMEDIATE")
    try { const val = fn(); db.exec("COMMIT"); return val } catch (e) { db.exec("ROLLBACK"); throw e }
  }
  function start(project, request, dispatchId) {
    if (typeof project !== "string" || project.length > 80 || !text(request) || request.length > 12000) throw problem("Enter a project request of up to 12,000 characters.",400)
    if (dispatchId !== undefined && (typeof dispatchId !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(dispatchId))) throw problem("Invalid intake request ID.",400)
    const id = randomUUID(), at = new Date().toISOString()
    const created = tx(() => {
      if (dispatchId) {
        const existing = db.prepare("SELECT run FROM sdlc_intakes WHERE project=? AND dispatch=?").get(project,dispatchId)
        if (existing) return existing.run
        db.prepare("INSERT INTO sdlc_intakes VALUES(?,?,?)").run(project,dispatchId,id)
      }
      db.prepare("INSERT INTO sdlc_runs(id,project,request,state,version,revision) VALUES(?,?,?,'INTAKE',1,1)").run(id,project,request)
      insert.run(id,1,1,null,"INTAKE","user","PRODUCT_REQUEST",at,JSON.stringify({request}))
      return id
    })
    if (created===id) queueMicrotask(() => drive(project,id))
    return created
  }
  function record(r,state,type,artifact,actor,version=r.version,error="") {
    if (state !== r.state && !routes[r.state]?.includes(state) && state !== "CANCELLED" && !(state === "INTAKE" && version === r.version+1)) throw Error("Invalid SDLC transition from " + r.state + " to " + state)
    const revision = r.revision + 1
    tx(() => {
      const result = db.prepare("UPDATE sdlc_runs SET state=?,version=?,revision=?,error=? WHERE id=? AND revision=?").run(state,version,revision,error,r.id,r.revision)
      if (!result.changes) throw problem("This task changed. Refresh and review the current version.")
      insert.run(r.id,revision,version,r.state,state,actor,type,new Date().toISOString(),JSON.stringify(artifact))
      if (type === "CODE_REVIEW" && state === "IMPLEMENTATION_APPROVAL" && artifact.decision === "APPROVED") {
        memory.remember(r, history(r.id), revision)
      }
    })
    if (milestones.has(type)) {
      notifications.emit("project:" + r.project, {
        id:r.id, revision, version, agent:actor, artifact:type, state,
        result:String(artifact.summary || artifact.decision || artifact.status || artifact.feature || type).slice(0,600)
      })
    }
    log("sdlc.transition",{task:r.id,previous:r.state,state,type,actor,version,revision})
  }
  async function drive(project,id) {
    if (active.has(id)) return
    const controller = new AbortController()
    active.set(id,controller)
    try {
      while (!controller.signal.aborted) {
        const r = one.get(id,project)
        if (!r || r.error || waiting.has(r.state)) return
        const events = history(id)
        let actor = roles[r.state]
        const started = Date.now()
        const timer = setInterval(() => {
          if (controller.signal.aborted) return
          const seconds = Math.floor((Date.now() - started) / 1000)
          progress.set(id, {project, id, revision:r.revision, agent:actor, seconds})
          log("sdlc.working", { task:id, state:r.state, agent:actor, seconds })
        }, actor === "developer" ? 60000 : 30000)
        try {
          if (events.at(-1).type === "HEALTH_VERIFIED" || (r.state === "RELEASE_VERIFICATION" && events.some(e=>e.version===r.version && e.type==="HEALTH_VERIFIED"))) {
            actor = "report"
            const artifacts = events.map(({version,type,actor,at,artifact}) => ({version,type,actor,at,artifact}))
            const report = { project,taskId:id,requirementVersion:r.version,originalRequest:r.request,artifacts }
            const summary = await providers.complete("report","Summarize the recorded delivery in the user's language. Include release status, evidence and known issues. Do not invent facts.", {
              project,taskId:id,version:r.version,release:artifacts.findLast(e=>e.type==="RELEASE_PACKAGE")?.artifact,
              deployment:artifacts.findLast(e=>e.type==="DEPLOYMENT")?.artifact,verification:artifacts.findLast(e=>e.type==="HEALTH_VERIFIED")?.artifact
            },{signal:controller.signal})
            controller.signal.throwIfAborted()
            record(r,"COMPLETED","FINAL_REPORT",{summary,...report},actor)
            return
          }
          const attempts = events.filter(e=>e.version===r.version && e.revision > (events.findLast(e=>e.type==="RETRY")?.revision || 0) && e.type==="IMPLEMENTATION")
          if (r.state==="FIXING_DEFECTS" && attempts.length >= 3) throw Error("Three candidates need fixes. Inspect QA and code review before retrying or changing the requirement.")
          const next = await step(r,events,providers,runner,controller.signal,memory)
          controller.signal.throwIfAborted()
          record(r,next.state,next.type,next.artifact,actor)
        } catch(e) {
          if (!controller.signal.aborted && one.get(id,project)?.revision === r.revision) {
            if (e instanceof ArtifactError && events.at(-1).type !== "ARTIFACT_REJECTED") {
              record(r,r.state,"ARTIFACT_REJECTED",{reason:e.message},actor)
              continue
            }
            record(r,r.state,"BLOCKED",{reason:e.message, ...(r.state==="QA_TESTING" ? {status:"NOT_TESTED"} : {})},actor,r.version,e.message)
          }
          return
        } finally { clearInterval(timer); progress.delete(id) }
      }
    } finally {
      if (active.get(id) === controller) active.delete(id)
      if (controller.signal.aborted) queueMicrotask(()=>drive(project,id))
    }
  }
  function act(project,id,{action,revision,answers,proposed,reason},token) {
    const r = read(project,id)
    if (r.revision !== revision || (terminal.has(r.state) && !(r.state === "COMPLETED" && action === "change"))) throw problem("This version is closed or stale. Refresh the task.")
    const last = type => r.events.findLast(e=>e.version===r.version && e.type===type)?.artifact
    const operator = "authorized local operator"
    if (action==="change") {
      if (!text(proposed) || !text(reason)) throw problem("Enter the proposed requirement and the reason for changing it.",400)
      record(r,"INTAKE","CHANGE_REQUEST",{changeId:"CR-"+randomUUID(),oldVersion:r.version,previousApprovedRevision:r.events.findLast(e=>e.type==="APPROVED_SPEC")?.revision ?? null,oldRequirement:r.events.findLast(e=>e.type==="CHANGE_REQUEST")?.artifact.proposed || r.request,
        proposed,reason,invalidatedVersion:r.version, releaseInFlight:r.state==="RELEASING" || r.state==="RELEASE_VERIFICATION"}, "user",r.version+1)
    } else if (action==="cancel") {
      record(r,"CANCELLED","CANCELLED",{reason:reason || "Cancelled by user", previousState:r.state},"user")
    } else if (action==="continue" && r.canContinue) {
      record(r,"RESOLVING_CLARIFICATION","DEFAULTS_REQUESTED",{questions:r.questions},"user",r.version+1)
    } else if (action==="answer" && ["REQUIREMENT_CLARIFICATION","DEVELOPER_BLOCKED"].includes(r.state)) {
      const pending = last("QUESTIONS").questions
      if (!pending.every(q => text(answers?.[q.questionId]))) throw problem("Answer each blocking question.",400)
      record(r,"INTAKE","ANSWERS",pending.map(q=>({...q,answer:answers[q.questionId]})),"user",r.version+1)
    } else if (action==="acceptException" && ["QA_FAILED","FIXING_DEFECTS"].includes(r.state)) {
      authorized(token)
      const qa = last("QA_REPORT"), plan = last("PLAN")
      const failed = plan.criteria.filter(c => !qa.cases.some(t=>t.criterionId===c.id) || qa.cases.some(t=>t.criterionId===c.id && t.status!=="PASS"))
      if (!text(reason) || !failed.length || failed.some(c=>c.mandatory) || !qa.evidence.length || qa.evidence.some(t=>t.status!=="PASS")) {
        throw problem("An exception needs a reason, passing test suites and passing evidence for all mandatory criteria.")
      }
      record(r,"CODE_REVIEW","QA_REPORT",{...qa,status:"PASS",exception:{criteria:failed.map(c=>c.id),reason,authorizedBy:operator,at:new Date().toISOString()}},operator)
    } else if (action==="retry" && r.error) {
      if (r.state==="RELEASING") authorized(token)
      record(r,r.state,"RETRY",{previousError:r.error},r.state==="RELEASING"?operator:"user")
    } else if (Object.hasOwn(gates,r.state) && action===gates[r.state] && !r.error) {
      authorized(token)
      const signed = {approvedBy:operator,approvedAt:new Date().toISOString(),version:r.version,revision}
      if (action==="approvePlan") {
        if (last("PLAN_DEBUG")?.decision!=="APPROVED" || last("PRODUCT_REVIEW")?.decision!=="CONFIRMED") throw problem("Plan reviews are incomplete.")
        record(r,"DEVELOPMENT_READY","APPROVED_SPEC",{...signed,status:"APPROVED",plan:last("PLAN"),requirements:last("PRODUCT_REQUIREMENTS"),baseline:last("RESEARCH_REPORT").baseline},operator)
      } else if (action==="approveImplementation") {
        if (last("QA_REPORT")?.status!=="PASS" || last("CODE_REVIEW")?.decision!=="APPROVED") throw problem("Implementation reviews are incomplete.")
        record(r,"RELEASE_READY","IMPLEMENTATION_APPROVED",signed,operator)
      } else {
        if (!last("RELEASE_PACKAGE")?.target) throw problem("Set the release target and submit a change request to approve it.")
        record(r,"RELEASING","RELEASE_AUTHORIZATION",{...signed,release:last("RELEASE_PACKAGE").releaseVersion,target:last("RELEASE_PACKAGE").target},operator)
      }
    } else throw problem("Action unavailable for " + r.state)
    progress.delete(id)
    active.get(id)?.abort()
    queueMicrotask(()=>drive(project,id))
    return read(project,id)
  }
  async function bundle(project,id,revision,signal) {
    const r = read(project,id)
    const impl = r.events.find(e=>e.revision===revision && e.type==="IMPLEMENTATION")
    if (!impl) throw problem("Candidate version not found.",404)
    const spec = r.events.find(e=>e.version===impl.version && e.type==="APPROVED_SPEC")
    return runner.bundle(project,spec.artifact.baseline,impl.artifact.changes,signal)
  }
  function recover() {
    for (const r of db.prepare("SELECT * FROM sdlc_runs WHERE error=''").all()) {
      if (waiting.has(r.state)) continue
      if (r.state==="RELEASING") record(r,r.state,"BLOCKED",{reason:"Deployment outcome unknown after restart."},"release",r.version,"Check deployment evidence before retrying with the same release ID.")
      else queueMicrotask(()=>drive(r.project,r.id))
    }
  }
  function progressFor(project) {
    return [...progress.values()].filter(tick => tick.project === project)
  }
  return {start,act,list,read,statusFor,recover,bundle,onToolResult,progressFor}
}
module.exports = {createLifecycle}
