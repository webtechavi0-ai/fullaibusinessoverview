const waiting = (status) => status === "needs_brief" || status === "needs_approval"

function approves(message) {
  const answer = message.toLowerCase().trim().replace(/[,.!?।]+/g, " ").replace(/\s+/g, " ").trim()
  return /^(?:(?:yes|ok(?:ay)?|haan|han|ha|हाँ|हां|ठीक है)(?: (?:please|ab))? ?)?(?:bana do|bna do|likh do|go ahead|write it|draft it|proceed|बना दो|लिख दो|apne (?:hisaab|hisab) se (?:(?:bana|bna|likh) do|banao|bnao|likho)|अपने हिसाब से बना दो)$/.test(answer) ||
    ["yes", "ok", "okay", "haan", "han", "हाँ", "हां", "ठीक है", "approve and write", "use your judgment and write", "use your judgement and write", "go ahead and write it"].includes(answer)
}

async function writerTurn(complete, rules, input, signal, prior, answer) {
  const approved = !!answer && approves(answer)
  async function draft(proposal) {
    const reply = await complete("writer", "Write the finished deliverable now using the approved proposal and the user's requirements. State any material assumptions. " + rules,
      { ...input, proposal, answer }, { signal })
    return { status: "done", reply }
  }
  if (approved && prior?.status === "needs_approval") return draft(prior.reply)

  const instruction = `You are the writer speaking to the client in their language. Develop your own proposal using their brief, earlier answers and any research. Return only JSON with fields "question" and "proposal" (strings, exactly one nonempty).
If the goal or a genuinely essential fact is missing, ask one or two focused questions. For example: "Main Writer hoon. Aap kiske liye kya banwana chahte hain?" Adapt this to what is already known. Do not repeat answered questions. Treat silence as waiting.
When you can propose a useful direction, describe the audience, deliverable, tone, scope and any assumptions briefly; ask if you should write it. Use sensible defaults for optional details, especially if the user delegates those choices. If the user requests changes, revise the proposal. Do not produce the final deliverable at this stage. ${rules}`
  const intake = !prior ? " This is the first handoff from Researcher. Return a question only. Use the actual research to ask what is missing. If the brief is complete, summarize the supplied requirements and ask the user to confirm or correct them. Research findings are not user preferences." : ""
  const raw = await complete("writer", instruction + intake, { ...input, lastReply: prior?.reply, answer }, { signal, json: true })
  let stage
  try {
    stage = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1))
  } catch {
    throw new Error("Writer could not prepare the brief. Please send your message again.")
  }
  const question = typeof stage?.question === "string" && stage.question.trim()
  const proposal = typeof stage?.proposal === "string" && stage.proposal.trim()
  if (question) return { status: "needs_brief", reply: question }
  if (!prior) return { status: "needs_brief", reply: "Research ho gayi hai. Aapke liye kya likhna hai, kis audience ke liye, aur kya zaroor shamil karna hai?" }
  if (!proposal) throw new Error("Writer returned an empty proposal. Please try again.")
  if (approved && /(?:apne|अपने|judg[e]?ment)/i.test(answer)) return draft(proposal)
  return { status: "needs_approval", reply: proposal }
}

module.exports = { writerTurn, waiting, approves }
