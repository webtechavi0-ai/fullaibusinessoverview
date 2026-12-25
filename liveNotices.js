// Each live connection owns its queue. A short quiet window gives the user's
// current turn priority and combines tools that finish together.
function createLiveNotices(deliver, enabled) {
  const pending = new Map()
  let ready = false
  let micActive = false
  let playing = false
  let modelBusy = false
  let closed = false
  let timer
  let awaitingSpeechUntil = 0

  function schedule() {
    clearTimeout(timer)
    if (closed || !ready || micActive || playing || modelBusy || !pending.size) return
    timer = setTimeout(() => {
      const batch = [...pending.entries()].slice(0, 5)
      for (const [key] of batch) pending.delete(key)
      if (deliver(batch.map(([,notice]) => notice))) modelBusy = true
      else schedule()
    }, Math.max(800, awaitingSpeechUntil - Date.now()))
  }
  return {
    add(key, notice) {
      if (closed || (!enabled && notice.event !== "writer_waiting")) return
      pending.set(key, notice)
      schedule()
    },
    enable(value) {
      enabled = value
      if (!enabled) for (const [key,n] of pending) if (n.event !== "writer_waiting") pending.delete(key)
      schedule()
    },
    ready() { ready = true; schedule() },
    mic(value) {
      if (value === micActive) return
      micActive = value
      // Allow the server to acknowledge the spoken turn even if its transcript
      // arrives after the mic falls silent. Background noise may yield no turn.
      if (!value) awaitingSpeechUntil = Date.now() + 1800
      schedule()
    },
    playback(value) { if (playing !== value) { playing = value; schedule() } },
    model(value) {
      modelBusy = value
      if (!value) awaitingSpeechUntil = 0
      schedule()
    },
    close() { closed = true; clearTimeout(timer); pending.clear() },
  }
}
module.exports = { createLiveNotices }
