const { test } = require("node:test")
const assert = require("node:assert/strict")
const { DatabaseSync } = require("node:sqlite")
const { setTimeout: wait } = require("node:timers/promises")
const { createWorkflow } = require("./workflow")
const providers = require("./providers")

async function settled(flow, project, id) {
  for (let i = 0; i < 100; i++) {
    const row = flow.rowsFor(project).find((row) => row.id === id)
    if (["done", "failed", "partial"].includes(row.status)) return row
    await wait(5)
  }
  assert.fail("Run did not settle")
}

test("a second conversation can read real progress during a handoff; sources and direct chats stay in their project", async () => {
  let unblock
  const pendingSearch = new Promise((resolve) => { unblock = resolve })
  const source = { title: "Documentation", url: "https://example.org/docs", excerpt: "verified detail" }
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    search: async () => pendingSearch,
    complete: async (agent, _instruction, input) => {
      if (input.message === "progress?") {
        assert.ok(input.projectHistory.some((row) => row.status === "searching"))
        return JSON.stringify({ reply: "Research is searching.", steps: [] })
      }
      if (input.message) return JSON.stringify({ reply: "Working", steps: [
        { agent: "research", task: "Look up the detail", query: "verified detail" },
        { agent: "designer", task: "Draft a note" },
      ] })
      if (agent === "research") { assert.deepEqual(input.sources, [source]); return "Found the detail" }
      if (agent === "designer" && input.previousSteps.length) {
        assert.equal(input.previousSteps[0].reply, "Found the detail")
        return "Draft ready"
      }
      if (agent === "brain") return "Here is the draft"
      assert.equal(input.thread.at(-1).reply, "Draft ready")
      return "Updated draft"
    },
  })
  const id = flow.start("A", "brain", "Build this")
  await wait(0)
  assert.deepEqual(flow.rowsFor("A").filter((row) => row.parent === id).map((row) => row.status), ["searching", "queued"])
  const status = flow.start("A", "brain", "progress?")
  assert.equal((await settled(flow, "A", status)).reply, "Research is searching.")
  unblock([source])
  const result = await settled(flow, "A", id)
  assert.equal(result.status, "done")
  assert.equal(result.sources[0].url, source.url)
  const direct = flow.start("A", "designer", "Revise")
  assert.equal((await settled(flow, "A", direct)).reply, "Updated draft")
  assert.deepEqual(flow.rowsFor("B"), [])
})

test("tool failure is visible to the specialist and Main Brain; restart marks unfinished work", async () => {
  const db = new DatabaseSync(":memory:")
  const flow = createWorkflow(db, {
    complete: async (_agent, _instruction, input) => input.results ? "Research blocked." :
      JSON.stringify({ reply: "Researching", steps: [{ agent: "research", task: "Find facts", query: "facts" }] }),
    search: async () => { throw new Error("Tavily unavailable") },
  })
  const id = flow.start("", "brain", "Research")
  assert.equal((await settled(flow, "", id)).status, "partial")
  assert.equal(flow.rowsFor("")[1].reply, "Tavily unavailable")
  assert.throws(() => flow.start("", "unknown", "hi"))
  db.prepare("UPDATE agent_work SET status='running' WHERE id=?").run(id)
  flow.recoverInterrupted()
  assert.equal(flow.rowsFor("")[0].status, "failed")
})

test("all three provider adapters use the configured model and Tavily keeps only web sources", async (t) => {
  const calls = []
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body) })
    return Response.json(url.includes("tavily") ? { results: [
      { title: "Article", url: "https://example.org", content: "Text" }, { url: "invalid" },
    ] } : { choices: [{ message: { content: "OK" } }] })
  })
  for (const provider of ["gemini", "openrouter", "groq"]) {
    const prefix = provider.toUpperCase()
    process.env[prefix + "_API_KEY"] = "test-key"
    process.env[prefix + "_MODEL"] = "test-model"
    process.env.BRAIN_PROVIDER = provider
    assert.equal(await providers.complete("brain", "system", { request: "hi" }), "OK")
    assert.equal(calls.at(-1).body.model, "test-model")
    assert.equal(calls.at(-1).headers.Authorization, "Bearer test-key")
  }
  assert.deepEqual(calls.map((c) => new URL(c.url).hostname), [
    "generativelanguage.googleapis.com", "openrouter.ai", "api.groq.com",
  ])
  process.env.TAVILY_API_KEY = "test-key"
  const results = await providers.search("test")
  assert.equal(results.length, 1)
  assert.equal(calls.at(-1).body.query, "test")
})

test("invalid planning output is regenerated before any assignments start", async () => {
  let attempts = 0
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    complete: async (agent, _instruction, input, options) => {
      if (input.message) {
        assert.equal(options.json, true)
        attempts++
        if (attempts === 1) return "I will assign this to the Designer."
        return 'Here is the plan:\n```json\n{"reply":"Delegating","steps":[{"agent":"designer","task":"Draft a note"}]}\n```'
      }
      return agent === "designer" ? "Draft" : "Summary"
    },
  })
  const id = flow.start("", "brain", "Draft a note")
  assert.equal((await settled(flow, "", id)).status, "done")
  assert.equal(attempts, 2)
  assert.deepEqual(flow.rowsFor("").filter((row) => row.parent === id).map((row) => row.agent), ["designer"])
})

test("two invalid plans leave all specialist queues empty", async () => {
  let attempts = 0
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    complete: async () => ++attempts === 1 ? '{"reply":"truncated' : '{"reply":"ok","steps":[{"agent":"unknown","task":"draft"}]}',
  })
  const id = flow.start("", "brain", "Draft a note")
  const result = await settled(flow, "", id)
  assert.equal(attempts, 2)
  assert.equal(result.status, "failed")
  assert.match(result.reply, /No tasks were assigned/)
  assert.equal(flow.rowsFor("").length, 1)
})

test("clear stops pending delegation without touching another project or newly submitted work", async () => {
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    complete: async (agent) => agent === "brain" ? pending : "New draft",
  })
  flow.start("B", "designer", "Keep")
  const id = flow.start("A", "brain", "Plan")
  flow.clear("A")
  const next = flow.start("A", "designer", "New task")
  release(JSON.stringify({ reply: "Old plan", steps: [{ agent: "planner", task: "Old task" }] }))
  await settled(flow, "A", next)
  assert.ok(id > 0)
  assert.deepEqual(flow.rowsFor("A").map((row) => row.prompt), ["New task"])
  assert.deepEqual(flow.rowsFor("B").map((row) => row.prompt), ["Keep"])
})

test("site research extracts the supplied page and excludes off-site search results", async (t) => {
  const homepage = "https://www.mantrauccharan.com/"
  const { siteUrls } = require("./sourceScope")
  const urls = siteUrls("Please read [" + homepage + "](" + homepage + ")")
  assert.deepEqual(urls, [homepage])
  process.env.TAVILY_API_KEY = "test"
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body)
    if (url.endsWith("/extract")) {
      assert.deepEqual(body.urls, urls)
      return Response.json({ results: [{ url: homepage, raw_content: "Site overview" }] })
    }
    assert.deepEqual(body.include_domains, ["mantrauccharan.com"])
    return Response.json({ results: [
      { url: "https://unrelated.example/hotel", content: "Wrong website" },
      { url: homepage + "temples", content: "Temple guide" },
    ] })
  })
  const result = await providers.search("site features", { urls })
  assert.deepEqual(result.map((s) => s.url), [homepage, homepage + "temples"])
})

test("a timed-out writer retries and completed deliverables survive summary failure", async () => {
  let attempts = 0
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    complete: async (agent, _instruction, input) => {
      if (input.message) return JSON.stringify({ reply: "Drafting", steps: [{ agent: "writer", task: "Write" }] })
      if (agent === "research") return "Reviewed the available requirements"
      if (agent === "writer" && !input.proposal) return JSON.stringify(input.answer ? { proposal: "Write a website proposal?" } : { question: "Which platform?" })
      if (agent === "writer" && ++attempts === 1) throw new DOMException("Timed out", "TimeoutError")
      if (agent === "writer") return "Website proposal"
      throw new Error("Summary unavailable")
    },
  })
  const id = flow.start("", "brain", "Estimate")
  await wait(0)
  flow.start("", "writer", "A mobile website")
  await wait(0)
  flow.start("", "writer", "ok bana do")
  const result = await settled(flow, "", id)
  assert.equal(attempts, 2)
  assert.equal(result.status, "partial")
  assert.match(result.reply, /Website proposal/)
})

test("clearing a box during delegation preserves the handoff, other chats and new messages", async () => {
  const db = new DatabaseSync(":memory:")
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const adapter = {
    complete: async (agent, _instruction, input) => {
      if (input.message) return JSON.stringify({ reply: "Delegating", steps: [{ agent: "designer", task: "Draft" }] })
      if (input.results) return input.results[0].reply
      if (input.task === "Draft") return pending
      if (input.task === "Fresh") assert.deepEqual(input.thread, [])
      return input.task
    },
  }
  const flow = createWorkflow(db, adapter)
  const keep = flow.start("B", "designer", "Keep")
  await settled(flow, "B", keep)
  const id = flow.start("A", "brain", "Prepare a draft")
  await wait(0)
  flow.clear("A", "designer")
  release("Finished draft")
  assert.equal((await settled(flow, "A", id)).reply, "Finished draft")
  const reloaded = createWorkflow(db, adapter)
  const visible = (project) => reloaded.rowsFor(project).filter((row) => !row.chat_cleared)
  assert.deepEqual(visible("A").map((r) => r.agent), ["brain"])
  assert.deepEqual(visible("B").map((r) => r.reply), ["Keep"])
  const fresh = reloaded.start("A", "designer", "Fresh")
  await settled(reloaded, "A", fresh)
  reloaded.clear("A", "brain")
  assert.deepEqual(visible("A").map((r) => r.reply), ["Fresh"])
  assert.throws(() => reloaded.clear("A", ""), /Unknown agent/)
})

test("Writer asks for requirements, revises its proposal, and resumes the same delegated run after approval", async () => {
  const db = new DatabaseSync(":memory:")
  let drafted = 0
  let reviewed = 0
  const adapter = {
    complete: async (agent, _instruction, input) => {
      if (input.message) return JSON.stringify({ reply: "Preparing brief", steps: [
        { agent: "writer", task: "Develop a proposal" }, { agent: "quality", task: "Review final text" },
      ] })
      if (agent === "research") return "Shop owners use email"
      if (agent === "quality") { reviewed++; assert.equal(input.previousSteps.at(-1).reply, "Final draft"); return "Reviewed" }
      if (agent === "writer") assert.equal(input.previousSteps.find(s => s.agent === "research").reply, "Shop owners use email")
      if (input.results) return "Complete"
      if (input.proposal) { drafted++; assert.equal(input.proposal, "Two short emails?"); return "Final draft" }
      if (!input.answer) return JSON.stringify({ question: "Who is the audience?" })
      return JSON.stringify({ proposal: input.answer === "Make it shorter" ? "Two short emails?" : "A series for shop owners?" })
    },
  }
  let flow = createWorkflow(db, adapter)
  const parent = flow.start("A", "brain", "Help me write an email")
  await wait(0)
  const writer = flow.rowsFor("A").find(r => r.agent === "writer").id
  assert.equal(flow.rowsFor("A").find(r => r.id === parent).status, "needs_brief")
  assert.throws(() => flow.start("B", "writer", "ok", writer))
  flow.start("A", "writer", "For shop owners", writer)
  await wait(0)
  flow.start("A", "brain", "Make it shorter", writer)
  await wait(0)
  flow = createWorkflow(db, adapter)
  flow.recoverInterrupted()
  const pending = flow.rowsFor("A").find(r => r.id === writer)
  assert.equal(pending.status, "needs_approval")
  assert.equal(pending.reply, "Two short emails?")
  assert.ok(pending.writer_turns.some(turn => turn.text === "For shop owners"))
  assert.equal(drafted, 0)
  assert.equal(reviewed, 0)
  flow.start("A", "brain", "ok bna do", writer)
  assert.throws(() => flow.start("A", "writer", "ok bna do", writer))
  const result = await settled(flow, "A", parent)
  assert.equal(result.reply, "Complete")
  assert.equal(result.status, "done")
  assert.equal(drafted, 1)
  assert.equal(reviewed, 1)
})

test("direct Writer can choose defaults on request, but silence never starts drafting", async () => {
  let drafted = 0
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    complete: async (_agent, _system, input) => {
      if (input.proposal) { drafted++; return "Draft using default tone" }
      return JSON.stringify(input.answer ? { proposal: "A concise guide with a friendly tone." } : { question: "Which tone do you prefer?" })
    },
  })
  const id = flow.start("", "writer", "Write a guide")
  await wait(0)
  assert.equal(drafted, 0)
  assert.equal(flow.rowsFor("")[0].status, "needs_brief")
  assert.equal(flow.start("", "writer", "Apne hisaab se banao"), id)
  assert.equal((await settled(flow, "", id)).reply, "Draft using default tone")
  assert.equal(drafted, 1)
})

test("ordinary agents report every 30 seconds until finished", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 })
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const flow = createWorkflow(new DatabaseSync(":memory:"), { complete: async () => pending })
  flow.start("A", "planner", "Prioritise tasks")
  const elapsed = () => flow.updatesFor("A").filter(u => u.kind === "working").map(u => u.seconds)
  t.mock.timers.tick(29999)
  assert.deepEqual(elapsed(), [])
  t.mock.timers.tick(1)
  for (let i=0;i<3;i++) t.mock.timers.tick(30000)
  assert.deepEqual(elapsed(), [30,60,90,120])
  finish("Ready")
  await new Promise(setImmediate)
  t.mock.timers.tick(60000)
  assert.deepEqual(elapsed(), [30,60,90,120])
})

test("waiting for a writer approval does not trigger a delay announcement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1000 })
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    complete: async (agent, _system, input) => agent === "research" ? "Brief reviewed" : JSON.stringify(input.answer ? { proposal: "Draft two emails?" } : { question: "Which audience?" }),
  })
  flow.start("", "writer", "Write a campaign")
  await new Promise(setImmediate)
  flow.start("", "writer", "Small businesses")
  await new Promise(setImmediate)
  t.mock.timers.tick(120_000)
  assert.deepEqual(flow.updatesFor("").map((u) => u.kind), ["done", "needs_brief", "needs_approval"])
})

test("a later research assignment moves ahead of Writer, which voices its exact question", async () => {
  const calls = []
  const spoken = []
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    complete: async (agent, _system, input) => {
      calls.push(agent)
      if (agent === "brain") return JSON.stringify({ reply: "Brief", steps: [
        { agent: "writer", task: "Write launch copy" }, { agent: "research", task: "Check launch brief" },
      ] })
      if (agent === "research") return "There are two customer segments."
      assert.equal(input.previousSteps[0].reply, "There are two customer segments.")
      return JSON.stringify({ question: "In dono customer groups mein pehle kisko target karna hai?" })
    },
  })
  const off = flow.onWriterPrompt("A", (brief) => spoken.push(brief))
  const id = flow.start("A", "brain", "Launch copy")
  await wait(0)
  off()
  assert.deepEqual(calls, ["brain","research","writer"])
  assert.equal(flow.rowsFor("A").find(row => row.id === id).reply, spoken[0].reply)
  assert.equal(flow.updatesFor("A").at(-1).spoken, "In dono customer groups mein pehle kisko target karna hai?")
})

test("failed direct research blocks Writer and a premature proposal cannot skip intake", async () => {
  let fail = true
  let writerCalls = 0
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    complete: async (agent) => {
      if (agent === "research") {
        if (fail) throw new Error("Research unavailable")
        return "Brief reviewed."
      }
      writerCalls++
      return JSON.stringify({ proposal: "Premature proposal" })
    },
  })
  const id = flow.start("", "writer", "Draft a launch email")
  assert.equal((await settled(flow,"",id)).status, "failed")
  assert.equal(writerCalls, 0)
  fail = false
  const next = flow.start("", "writer", "Draft a launch email")
  await wait(0)
  assert.equal(flow.rowsFor("").find(row => row.id === next).status, "needs_brief")
  assert.equal(writerCalls, 1)
})

test("ordinary Writer and Researcher chats answer directly and keep follow-up context", async () => {
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    directChat: async (agent, _role, input) => {
      if (input.message === "And in Hindi?") assert.equal(input.thread.at(-1).reply, "Hello!")
      return { action: "reply", text: input.message === "Hi" ? "Hello!" : "Namaste!" }
    },
    complete: () => assert.fail("A conversational reply does not start a specialist task"),
    search: () => assert.fail("Small talk should not trigger search"),
  })
  for (const agent of ["writer", "research"]) {
    const id = flow.start("A", agent, "Hi")
    assert.equal((await settled(flow, "A", id)).reply, "Hello!")
    const next = flow.start("A", agent, "And in Hindi?")
    assert.equal((await settled(flow, "A", next)).reply, "Namaste!")
  }
  assert.equal(flow.rowsFor("A").length, 4)
})

test("a direct question can select web research from the Planner box", async () => {
  const flow = createWorkflow(new DatabaseSync(":memory:"), {
    directChat: async () => ({ action: "search", query: "current documentation" }),
    search: async (query) => {
      assert.equal(query, "current documentation")
      return [{ url: "https://example.org/docs", title: "Documentation", excerpt: "A detail" }]
    },
    complete: async (_agent, _role, input) => input.sources[0].excerpt,
  })
  const row = await settled(flow, "", flow.start("", "planner", "Check the current documentation"))
  assert.equal(row.reply, "A detail")
  assert.equal(row.sources.length, 1)
})

test("hybrid chat uses Ollama and coding, QA and review use the coding model", async t => {
  const saved = process.env
  process.env = {CHAT_ROUTING:"hybrid", OLLAMA_MODEL:"local", GEMINI_API_KEY:"test", CODING_MODEL:"coding-test"}
  t.after(() => {process.env = saved})
  const models=[]
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    models.push([new URL(url).hostname,JSON.parse(options.body).model])
    return Response.json({choices:[{message:{content:'{"action":"reply","text":"Hello"}'}}]})
  })
  await providers.directChat("developer","Developer",{message:"Hi"})
  for (const agent of ["brain","assistant","developer","qa","code_review"]) await providers.complete(agent,"Work",{})
  assert.deepEqual(models.slice(0,3),Array(3).fill(["127.0.0.1","local"]))
  assert.deepEqual(models.slice(3),Array(3).fill(["generativelanguage.googleapis.com","coding-test"]))
  assert.equal(providers.connections().routeModels.developer,"coding-test")
})

test("shared routing uses the Main Brain provider across all text roles", () => {
  const saved = process.env.CHAT_ROUTING
  try {
    process.env.CHAT_ROUTING = "shared"
    process.env.BRAIN_PROVIDER = "groq"
    const { shared, routes } = providers.connections()
    assert.equal(shared, true)
    assert.deepEqual([...new Set(Object.values(routes))], ["groq"])
  } finally {
    if (saved === undefined) delete process.env.CHAT_ROUTING
    else process.env.CHAT_ROUTING = saved
  }
})

test("local Ollama uses the configured URL, JSON planning and keyless agent routing", async (t) => {
  const saved = process.env
  process.env = { CHAT_ROUTING: "per-agent", OLLAMA_MODEL: "local-test", WRITER_PROVIDER: "ollama" }
  t.after(() => { process.env = saved })
  const calls = []
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, headers: options.headers, body: JSON.parse(options.body) })
    return Response.json({ choices: [{ message: { content: '{"reply":"OK","steps":[]}' } }] })
  })
  assert.equal(providers.connections().routes.brain, "ollama")
  assert.deepEqual(providers.connections().services.find(s => s.id === "ollama").missing, [])
  await providers.complete("brain", "Plan", {}, { json: true })
  assert.equal(calls[0].url, "http://127.0.0.1:11434/v1/chat/completions")
  assert.deepEqual(calls[0].body.response_format, { type: "json_object" })
  assert.equal(calls[0].body.model, "local-test")
  assert.equal(calls[0].headers.Authorization, undefined)
  process.env.OLLAMA_BASE_URL = "http://localhost:12000/v1/"
  await providers.complete("writer", "Write", {})
  assert.equal(calls[1].url, "http://localhost:12000/v1/chat/completions")
  assert.equal(calls[1].body.response_format, undefined)
  delete process.env.OLLAMA_MODEL
  await assert.rejects(providers.complete("writer", "Write", {}), /Configure OLLAMA_MODEL/)
})

test("assistant reads the selected project's visible Main Guru response and step errors", () => {
  const db = new DatabaseSync(":memory:")
  const flow = createWorkflow(db, {})
  const insert = db.prepare("INSERT INTO agent_work(project,parent,agent,prompt,status,reply) VALUES(?,?,?,?,?,?)")
  const { lastInsertRowid } = insert.run("A", null, "brain", "Review", "partial", "One step failed.")
  insert.run("A", lastInsertRowid, "writer", "Write", "failed", "Writer timed out.")
  insert.run("B", null, "brain", "Other project", "done", "Different result.")
  const { mainBrain } = flow.assistantContext("A")
  assert.equal(mainBrain.reply, "One step failed.")
  assert.equal(mainBrain.steps[0].error, "Writer timed out.")
  flow.clear("A", "writer")
  assert.deepEqual(flow.assistantContext("A").mainBrain.steps, [])
  flow.clear("A", "brain")
  assert.equal(flow.assistantContext("A").mainBrain, null)
  assert.equal(flow.assistantContext("B").mainBrain.reply, "Different result.")
  db.close()
})

test("Ollama trims older history on context overflow and keeps the user question and JSON mode", async (t) => {
  const saved = process.env
  process.env = { CHAT_ROUTING: "shared", BRAIN_PROVIDER: "ollama", OLLAMA_MODEL: "local-test" }
  t.after(() => { process.env = saved })
  const calls = []
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const body = JSON.parse(options.body)
    calls.push(body)
    if (calls.length === 1) return Response.json({ error: { message: "prompt is longer than the context length" } }, { status: 400 })
    return Response.json({ choices: [{ message: { content: '{"reply":"OK","steps":[]}' } }] })
  })
  const input = { message: "What happened?", projectHistory: Array.from({ length: 30 }, (_, id) => ({ id, reply: "x".repeat(2000) })) }
  await providers.complete("brain", "Return JSON", input, { json: true })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].response_format, { type: "json_object" })
  const trimmed = JSON.parse(calls[1].messages[1].content)
  assert.equal(trimmed.message, input.message)
  assert.equal(trimmed.projectHistory.at(-1).id, 29)
  assert.ok(calls[1].messages[1].content.length < calls[0].messages[1].content.length)
})
