// Callers select diagnostic fields. Never pass request bodies, headers or audio frames.
const keys = Object.entries(process.env)
  .filter(([name, value]) => /(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(name) && value)
  .map(([, value]) => value)

function redact(value) {
  if (typeof value !== "string") return value
  for (const key of keys) value = value.replaceAll(key, "[redacted]")
  return value
    .replace(/\bBearer\s+[\w./+=-]+/gi, "Bearer [redacted]")
    .replace(/(["']?(?:[\w-]*(?:api[_-]?key|token|password|secret)|key)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}]+)/gi, "$1[redacted]")
    .replace(/\b(?:sk-|gsk_|tvly-|AIza)[\w-]{10,}/g, "[redacted]")
}

module.exports = function log(event, fields = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), event, ...fields }, (_, value) => redact(value))
  if (fields.error || fields.status === "failed" || fields.status >= 400) console.error(line)
  else console.info(line)
}

module.exports.redact = redact
