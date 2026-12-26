const {test} = require("node:test")
const assert = require("node:assert/strict")
const {DatabaseSync} = require("node:sqlite")
const {setTimeout:delay} = require("node:timers/promises")
const {createLifecycle} = require("./sdlc")
const {createWorkflow} = require("./workflow")
const runner = require("./sdlcRunner")

const fieldObject = names => Object.fromEntries(names.split(" ").map(k=>[k,"Reviewed "+k]))
const plan = {...fieldObject("feature scope outOfScope functionalRequirements nonFunctionalRequirements userJourneys businessRules ui api database permissions errorHandling edgeCases dependencies affectedModules sequence testingStrategy security definitionOfDone confirmedFacts assumptions"),
  files:["index.js","index.test.js"], criteria:[{description:"Returns 2 for 1 + 1",test:"Run arithmetic test",requirements:["FR-1","NFR-1"]}],
  impact:fieldObject("plan modules tests documentation security compatibility")}
const questions = [{question:"Which roles can add?",reason:"Permission affects the API.",interpretations:["Admins","Everyone"]}]

function fixture(t, overrides={}, viaChat=false) {
  const db = new DatabaseSync(overrides.dbFile || ":memory:")
  const calls = []
  const token = "local-test"
  const prior = process.env.SDLC_APPROVAL_TOKEN
  process.env.SDLC_APPROVAL_TOKEN = token
  t.after(()=>{if(prior===undefined) delete process.env.SDLC_APPROVAL_TOKEN; else process.env.SDLC_APPROVAL_TOKEN=prior})
  const providers = {complete:async(role,instruction,input)=>{
    calls.push({role,input})
    if (overrides[role]) return JSON.stringify(await overrides[role](input,instruction))
    switch(role) {
      case "product_owner": return JSON.stringify(input.plan ? {decision:"CONFIRMED",rationale:"Matches the brief"} :
        {decision:"READY",...fieldObject("problem outcome users permissions rules constraints functional nonFunctional")})
      case "research": return JSON.stringify(fieldObject("findings architecture options recommendation risks unknowns"))
      case "planner": return JSON.stringify(plan)
      case "plan_debugger": return JSON.stringify({decision:"APPROVED",findings:fieldObject(input.topics.join(" ")),checkedCriteria:input.plan.criteria.map(c=>c.id),checkedRequirements:input.plan.requirements.map(r=>r.id),blockers:[]})
      case "developer": return JSON.stringify({decision:"IMPLEMENTED",summary:"Implemented addition",edits:[{path:"index.js",content:"export const add=(a,b)=>a+b"}]})
      case "qa":
        if (input.suites) return JSON.stringify({scenarios:input.criteria.map(c=>({criterionId:c.id,suite:"unit",steps:"Run arithmetic test",expected:"2"}))})
        return JSON.stringify({cases:input.criteria.map(c=>({criterionId:c.id,suite:"unit",status:"PASS",expected:"2",observed:"1 + 1 = 2",reproduction:"Run unit"}))})
      case "code_review": return JSON.stringify({decision:"APPROVED",findings:["Checked diff and test mapping"],rationale:"In scope"})
      case "release": return JSON.stringify(fieldObject("notes prerequisites instructions rollback knownIssues"))
      case "report": return "Released and verified"
      default: throw Error("Unexpected agent: "+role)
    }
  }}
  const tools = {...runner, verifyCandidate:async()=>"fixture-candidate", inspect:async()=>({files:[],target:"fixture",testSuites:["unit"]}),
    tests:async()=>[{suite:"unit",status:"PASS",output:"1 + 1 = 2"}],
    release:async(action,project,base,changes,id)=>({target:"fixture",releaseVersion:id,evidence:action+" verified locally"}),
    ...overrides.runner }
  const flow = createLifecycle(db,providers,tools)
  const chat = viaChat && createWorkflow(db,providers,flow)
  const workId = chat && chat.start("A","developer","Add arithmetic")
  const id = chat ? chat.rowsFor("A")[0].software_task : flow.start("A","Add arithmetic")
  const get = ()=>flow.read("A",id)
  const act = (action,props={},key=token)=>flow.act("A",id,{action,revision:get().revision,...props},key)
  const until = async state => {
    for (let i=0;i<200;i++){ const r=get(); if(r.error) assert.fail(r.error); if(r.state===state)return r; await delay(2) }
    assert.fail("Stage not reached: "+state+", now "+get().state)
  }
  return {db,flow,providers,id,get,act,until,calls,chat,workId}
}

test("three human gates, independent QA and review, immutable artifacts and verified final report",async t=>{
  const f=fixture(t)
  await f.until("WAITING_FOR_USER_APPROVAL")
  const revision=f.get().revision
  assert.equal(f.calls.some(c=>c.role==="developer"),false)
  assert.throws(()=>f.act("approvePlan",{},"wrong"),/operator token/)
  assert.throws(()=>f.act("authorizeRelease"),/unavailable/)
  f.act("approvePlan")
  assert.throws(()=>f.act("approvePlan",{revision}),/stale/)
  await f.until("IMPLEMENTATION_APPROVAL")
  assert.equal(f.calls.some(c=>c.role==="release"),false)
  f.act("approveImplementation")
  await f.until("WAITING_FOR_RELEASE_APPROVAL")
  assert.equal(f.get().events.some(e=>e.type==="DEPLOYMENT"),false)
  f.act("authorizeRelease")
  const final=await f.until("COMPLETED")
  assert.ok(final.events.find(e=>e.type==="FINAL_REPORT").artifact.artifacts.some(e=>e.type==="HEALTH_VERIFIED"))
  assert.throws(()=>f.db.prepare("UPDATE sdlc_events SET actor='ai'").run(),/Immutable/)
  assert.throws(()=>f.flow.read("B",f.id),/not found/)
})

test("clarifications and mid-development changes require a fresh version and invalidate stale work",async t=>{
  let first=true, unblock, notify
  const started=new Promise(r=>{notify=r})
  const f=fixture(t,{plan_debugger:input=>{
    if(first){first=false;return {decision:"CLARIFICATION_REQUIRED",questions}}
    return {decision:"APPROVED",findings:fieldObject(input.topics.join(" ")),checkedCriteria:input.plan.criteria.map(c=>c.id),checkedRequirements:input.plan.requirements.map(r=>r.id),blockers:[]}
  },developer:async()=>{notify();await new Promise(r=>{unblock=r});return {decision:"IMPLEMENTED",summary:"Old candidate",edits:[{path:"index.js",content:"old"}]}}})
  const pending=await f.until("REQUIREMENT_CLARIFICATION")
  assert.throws(()=>f.act("answer",{answers:{}}),/each blocking/)
  const q=pending.events.at(-1).artifact.questions[0]
  f.act("answer",{answers:{[q.questionId]:"Admins only"}})
  await f.until("WAITING_FOR_USER_APPROVAL")
  f.act("approvePlan"); await started
  f.act("change",{proposed:"Use scoped permissions",reason:"Change requested by owner"})
  unblock()
  const revised=await f.until("WAITING_FOR_USER_APPROVAL")
  assert.equal(revised.version,3)
  assert.ok(revised.events.some(e=>e.version===2 && e.type==="APPROVED_SPEC"))
  assert.equal(revised.events.some(e=>e.type==="IMPLEMENTATION"),false)
})

test("chat continuation resolves the original task's questions and still stops for plan approval",async t=>{
  const f=fixture(t,{product_owner:input=>{
    if (input.plan) return {decision:"CONFIRMED",rationale:"Defaults are documented for review"}
    if (!input.delegatedQuestions.length) return {decision:"CLARIFICATION_REQUIRED",questions}
    assert.equal(input.request,"Add arithmetic")
    assert.equal(input.delegatedQuestions[0].questions[0].question,questions[0].question)
    return {decision:"READY",assumptions:["Admins only, pending review"],...fieldObject("problem outcome users permissions rules constraints functional nonFunctional")}
  }},true)
  await f.until("REQUIREMENT_CLARIFICATION")
  const pending=f.chat.rowsFor("A")[0].lifecycle
  assert.equal(pending.status,"awaiting_input")
  assert.equal(pending.questions[0].question,questions[0].question)
  assert.equal(pending.canContinue,true)
  assert.equal(f.chat.start("A","developer","continue"),f.workId)
  assert.equal(f.get().state,"RESOLVING_CLARIFICATION")
  assert.equal(f.chat.start("A","developer","continue"),f.workId)
  const gate=await f.until("WAITING_FOR_USER_APPROVAL")
  assert.equal(gate.version,2)
  assert.equal(f.chat.start("A","developer","continue"),f.workId)
  assert.equal(f.get().revision,gate.revision)
  assert.equal(f.chat.rowsFor("A")[0].lifecycle.requiredAction,"approvePlan")
  assert.equal(f.flow.list("A").length,1)
  assert.equal(f.chat.rowsFor("A").length,1)
  assert.deepEqual(gate.events.filter(e=>e.state==="INTAKE").map(e=>e.type),["PRODUCT_REQUEST"])
})

test("essential facts still require an answer after the user delegates defaults",async t=>{
  const f=fixture(t,{product_owner:()=>({decision:"CLARIFICATION_REQUIRED",questions})},true)
  await f.until("REQUIREMENT_CLARIFICATION")
  f.chat.start("A","developer","continue")
  const blocked=await f.until("REQUIREMENT_CLARIFICATION")
  assert.equal(blocked.version,2)
  assert.equal(blocked.canContinue,false)
  assert.equal(blocked.requiredAction,"answer")
  assert.equal(f.chat.start("A","developer","continue"),f.workId)
  assert.equal(f.get().revision,blocked.revision)
})

test("QA cannot pass an unobserved criterion and fixes must be retested",async t=>{
  let attempt=0
  const f=fixture(t,{runner:{tests:async()=>[{suite:"unit",status:"PASS",output:++attempt===1?"No matching test":"1 + 1 = 2"}]}})
  await f.until("WAITING_FOR_USER_APPROVAL");f.act("approvePlan")
  const r=await f.until("IMPLEMENTATION_APPROVAL")
  const reports=r.events.filter(e=>e.type==="QA_REPORT")
  assert.deepEqual(reports.map(e=>e.artifact.status),["FAIL","PASS"])
  assert.match(r.events.find(e=>e.type==="DEFECTS").artifact[0].id,/^DEF-/)
  assert.throws(()=>runner.candidate({files:[]},["index.js"],[{path:"../bad",content:"x"}]),/path/)
})

test("verified fixes persist on disk and guide later coding in the same project",async t=>{
  const fs = require("node:fs")
  const path = require("node:path")
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(),"verified-fix-"))
  const dbFile = path.join(dir,"projects.sqlite")
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  let attempt=0
  const f=fixture(t,{dbFile,developer:input=>({
    decision:"IMPLEMENTED", summary: input.defects ? "Add both operands" : "Initial implementation",
    edits:[{path:"index.js",content:input.defects ? "export const add=(a,b)=>a+b" : "export const add=(a,b)=>a"}]
  }),runner:{tests:async()=>[{suite:"unit",status:++attempt===1?"FAIL":"PASS",output:attempt===1?"Wrong sum":"1 + 1 = 2"}]}})
  await f.until("WAITING_FOR_USER_APPROVAL")
  f.act("approvePlan")
  await f.until("IMPLEMENTATION_APPROVAL")
  assert.equal(f.calls.find(c=>c.role==="developer").input.verifiedFixes.length,0)
  assert.equal(f.calls.filter(c=>c.role==="developer")[1].input.verifiedFixes.length,0)
  f.db.close()
  assert.ok(fs.existsSync(path.join(dir,"projects-mistakes.sqlite")))
  const next=fixture(t,{dbFile})
  await next.until("WAITING_FOR_USER_APPROVAL")
  next.act("approvePlan")
  await next.until("IMPLEMENTATION_APPROVAL")
  const lessons=next.calls.find(c=>c.role==="developer").input.verifiedFixes
  assert.equal(lessons.length,1)
  assert.equal(lessons[0].correction,"Add both operands")
  assert.deepEqual(lessons[0].suites,["unit"])
  const memory=require("./mistakeMemory").createMistakeMemory(next.db)
  assert.deepEqual(memory.recent("B"),[])
  assert.equal(memory.recent("A").length,1)
  next.db.close()
})

test("direct Developer and Main Brain software delegation enter intake before any coding",async()=>{
  const db=new DatabaseSync(":memory:"), started=[]
  const providers={complete:async(role)=>{assert.equal(role,"brain");return JSON.stringify({reply:"Implement",steps:[{agent:"developer",task:"code"}]})}}
  const flow=createWorkflow(db,providers,{start:(project,msg)=>{started.push(msg);return "task-id"},list:()=>[]})
  flow.start("A","developer","Build A")
  flow.start("A","brain","Build B")
  await new Promise(setImmediate)
  assert.deepEqual(started,["Build A","Build B"])
  assert.ok(flow.rowsFor("A").every(r=>r.reply.includes("task-id")))
})

test("repository baseline and hooks operate on the reviewed candidate and preserve the original checkout",async t=>{
  const fs=require("node:fs/promises"),path=require("node:path"),os=require("node:os")
  const exec=require("node:util").promisify(require("node:child_process").execFile)
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"sdlc-runner-test-"))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const repo=path.join(root,"repo"),signal=new AbortController().signal
  await fs.mkdir(repo)
  await fs.writeFile(path.join(repo,"index.js"),"before")
  await fs.writeFile(path.join(repo,"dependency.txt"),"baseline dependency")
  const git=(...args)=>exec("git",["-C",repo,...args])
  await git("init","-q");await git("add",".")
  await git("-c","user.name=Fixture","-c","user.email=test@example.invalid","commit","-qm","baseline")
  const hook=path.join(root,"verify-candidate")
  await fs.writeFile(hook,'#!/bin/sh\nset -eu\ntest "$(cat "$1/index.js")" = after\ntest "$(cat "$1/dependency.txt")" = "baseline dependency"\nprintf "Verified %s on %s" "$3" "$2"\n',{mode:0o700})
  const config=path.join(root,"projects.json"),env=process.env.SDLC_PROJECTS_FILE
  process.env.SDLC_PROJECTS_FILE=config
  t.after(()=>{if(env===undefined)delete process.env.SDLC_PROJECTS_FILE;else process.env.SDLC_PROJECTS_FILE=env})
  await fs.writeFile(config,JSON.stringify({fixture:{repo,files:["index.js"],target:"fixture",deploy:hook,verify:hook}}))
  const base=await runner.inspect("fixture",signal)
  assert.equal(base.files[0].content,"before")
  await assert.rejects(runner.validatePaths("fixture",base,["dependency.txt"],signal),/Select the existing file/)
  const edits=runner.candidate(base,["index.js"],[{path:"index.js",content:"after"}])
  const hash=await runner.verifyCandidate("fixture",base,edits,signal)
  assert.match(hash,/^[0-9a-f]{64}$/)
  const archive=await runner.bundle("fixture",base,edits,signal)
  try {assert.equal((await exec("tar",["-xOzf",archive.file,"./index.js"])).stdout,"after")}
  finally {await archive.cleanup()}
  assert.equal((await runner.release("verify","fixture",base,edits,"v1",signal)).evidence,"Verified v1 on fixture")
  assert.equal(await fs.readFile(path.join(repo,"index.js"),"utf8"),"before")
  await assert.rejects(runner.tests("fixture",base,edits,signal),/NOT_TESTED/)
})

test("an approved Developer reports at 60 seconds and cancelling discards its pending candidate",async t=>{
  let entered,complete
  const started=new Promise(resolve=>{entered=resolve})
  const f=fixture(t,{developer:()=>{entered();return new Promise(r=>{complete=r})}})
  await f.until("WAITING_FOR_USER_APPROVAL")
  t.mock.timers.enable({apis:["setInterval","Date"],now:1000})
  f.act("approvePlan");await started
  t.mock.timers.tick(30000)
  assert.equal(f.flow.list("A")[0].elapsed,0)
  t.mock.timers.tick(30000)
  assert.equal(f.flow.list("A")[0].elapsed,60)
  assert.deepEqual(f.flow.progressFor("A"),[{id:f.id,project:"A",revision:f.get().revision,agent:"developer",seconds:60}])
  assert.deepEqual(f.flow.progressFor("B"),[])
  t.mock.timers.tick(60000)
  assert.equal(f.flow.progressFor("A")[0].seconds,120)
  f.act("cancel")
  assert.deepEqual(f.flow.progressFor("A"),[])
  complete({decision:"IMPLEMENTED",summary:"Late work",edits:[{path:"index.js",content:"stale"}]})
  await new Promise(setImmediate)
  const final=f.get()
  assert.equal(final.state,"CANCELLED")
  assert.equal(final.events.some(e=>e.type==="IMPLEMENTATION"),false)
})

test("a blocked review returns to planning and release verification retries do not redeploy",async t=>{
  let passes=0,deploys=0,checks=0
  const f=fixture(t,{plan_debugger:input=>({
    decision:++passes===1?"PLAN_REVISION_REQUIRED":"APPROVED",findings:fieldObject(input.topics.join(" ")),
    checkedCriteria:input.plan.criteria.map(c=>c.id),checkedRequirements:input.plan.requirements.map(r=>r.id),blockers:passes===1?["Clarify test mapping"]:[]
  }),runner:{release:async(action)=>{
    if(action==="deploy") deploys++
    else if(++checks===1) throw Error("Health check unavailable")
    return {evidence:"fixture healthy"}
  }}})
  const planGate=await f.until("WAITING_FOR_USER_APPROVAL")
  assert.equal(planGate.events.filter(e=>e.type==="PLAN").length,2)
  f.act("approvePlan");await f.until("IMPLEMENTATION_APPROVAL")
  f.act("approveImplementation");await f.until("WAITING_FOR_RELEASE_APPROVAL")
  f.act("authorizeRelease")
  for(let i=0;i<100 && !f.get().error;i++) await delay(2)
  assert.equal(f.get().state,"RELEASE_VERIFICATION")
  assert.match(f.get().error,/Health check/)
  f.act("retry");await f.until("COMPLETED")
  assert.equal(deploys,1)
  assert.equal(checks,2)
})

test("broadcast handoffs share one intake per project", async()=>{
  const db=new DatabaseSync(":memory:"),flow=createLifecycle(db,{complete:async()=>JSON.stringify({decision:"CLARIFICATION_REQUIRED",questions})})
  const first=flow.start("A","Add a feature","broadcast-1")
  assert.equal(flow.start("A","Add a feature","broadcast-1"),first)
  assert.notEqual(flow.start("B","Add a feature","broadcast-1"),first)
  await new Promise(setImmediate)
  assert.equal(flow.list("A").length,1)
  db.close()
})
