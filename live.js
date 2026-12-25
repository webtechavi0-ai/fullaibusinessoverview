const log = require("./log")
// Real-time voice: relays audio between the app and the Gemini Live API.
// The app never sees the API key.
const { WebSocket, WebSocketServer } = require("ws")

const URL_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"

module.exports = function attachLive(server, allowedOrigins, workflow) {
  const MODEL = process.env.LIVE_MODEL || "gemini-live-1"
  const VOICE = process.env.LIVE_VOICE || "Aoede"
  // WebSockets are not covered by CORS, so the origin is checked here.
  const wss = new WebSocketServer({
    server,
    path: "/live",
    maxPayload: 1024 * 1024,
    verifyClient: ({ origin }) => allowedOrigins.includes(origin),
  })

  wss.on("connection", (client, request) => {
    const project = (new URL(request.url, "http://localhost").searchParams.get("project") || "").slice(0, 80)
    log("live.connected", { project })
    const send = (message) => {
      if (client.readyState !== WebSocket.OPEN) return
      if (message.type !== "audio") log("live.event", { project, type: message.type, text: message.text, error: message.message })
      client.send(JSON.stringify(message))
    }
    const fail = (message) => {
      send({ type: "error", message })
      client.close()
    }
    if (!process.env.GEMINI_API_KEY) return fail("GEMINI_API_KEY is empty in the backend .env file.")

    const gemini = new WebSocket(`${URL_BASE}?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`)
    let ready = false
    function askWriterQuestion(brief) {
      if (!ready || gemini.readyState !== WebSocket.OPEN || client.readyState !== WebSocket.OPEN) return
      gemini.send(JSON.stringify({ realtimeInput: { text: JSON.stringify({
        event: "writer_waiting", writerId: brief.id, question: brief.reply,
      }) } }))
    }
    const unsubscribe = workflow.onWriterPrompt(project, askWriterQuestion)

    gemini.on("open", () => {
      gemini.send(
        JSON.stringify({
          setup: {
            model: `models/${MODEL}`,
            tools: [{ functionDeclarations: [
              { name: "reply_to_writer", description: "Relay the actual user's spoken requirements, changes or approval to the specific waiting Writer brief.",
                parameters: { type: "OBJECT", properties: { writerId: { type: "INTEGER" }, answer: { type: "STRING" } }, required: ["writerId", "answer"] } },
              { name: "project_progress", description: "Read Main Guru’s latest response or error, delegated step statuses and visible project history." },
              { name: "ask_main_brain", description: "Submit the user's request to Main Brain for planning and specialist work.",
                parameters: { type: "OBJECT", properties: { message: { type: "STRING" } }, required: ["message"] } },
            ] }],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } },
            },
            systemInstruction: {
              parts: [
                {
                  text:
                    "You are a friendly woman working as the voice assistant. " +
                    "On a writer_waiting event, speak its question to the user and wait. When the user answers that question, call reply_to_writer with their answer and that writerId. An event is not a user answer. " +
                    "For work requests call ask_main_brain once. For progress, responses or errors from Main Guru (Main Brain), call project_progress and explain the recorded result. Report the returned state accurately. " +
                    (project ? `The selected project is "${project}". ` : "No project is selected. ") +
                    "You understand and speak Hindi and English. Answer in the language the user just spoke; " +
                    "if they mix both, reply in natural Hinglish. In Hindi, use feminine verb forms for yourself. " +
                    "Keep answers to one to three short sentences. " +
                    "You cannot publish, send or change anything, so never claim that you did.",
                },
              ],
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 600 } },
            contextWindowCompression: { slidingWindow: {} },
          },
        }),
      )
    })

    gemini.on("message", (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.toolCall?.functionCalls?.length) {
        const functionResponses = message.toolCall.functionCalls.map(({ id, name, args }) => {
          let response
          try {
            if (name === "project_progress") response = workflow.assistantContext(project)
            else if (name === "reply_to_writer" && Number.isSafeInteger(args?.writerId)) response = { accepted: workflow.start(project, "writer", args.answer, args.writerId) }
            else if (name === "ask_main_brain") response = { accepted: workflow.start(project, "brain", args?.message) }
            else response = { error: "Unknown tool" }
          } catch (error) {
            response = { error: error.message }
          }
          log("live.tool", { project, name, error: response.error })
          return { id, name, response }
        })
        gemini.send(JSON.stringify({ toolResponse: { functionResponses } }))
      }
      if (message.setupComplete) {
        ready = true
        send({ type: "ready" })
        const pending = workflow.rowsFor(project).findLast((row) => row.agent === "writer" && !row.chat_cleared &&
          ["needs_brief", "needs_approval"].includes(row.status))
        if (pending) askWriterQuestion(pending)
      }
      const content = message.serverContent
      if (!content) return
      if (content.interrupted) send({ type: "interrupted" })
      if (content.inputTranscription?.text) send({ type: "input", text: content.inputTranscription.text })
      if (content.outputTranscription?.text) send({ type: "output", text: content.outputTranscription.text })
      for (const part of content.modelTurn?.parts || []) {
        if (part.inlineData?.data) send({ type: "audio", data: part.inlineData.data })
      }
      if (content.turnComplete) send({ type: "turnComplete" })
    })

    gemini.on("error", (error) => fail(`Live voice connection failed: ${error.message}`))
    gemini.on("close", (code, reason) => fail(`Live voice ended: ${reason.toString() || `code ${code}`}`))

    client.on("message", (raw) => {
      if (!ready || gemini.readyState !== WebSocket.OPEN) return
      let message
      try {
        message = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (message.type === "audio") {
        gemini.send(JSON.stringify({ realtimeInput: { audio: { data: message.data, mimeType: "audio/pcm;rate=16000" } } }))
      }
    })
    client.on("close", (code) => {
      log("live.closed", { project, code })
      unsubscribe()
      gemini.close()
    })
  })
}
