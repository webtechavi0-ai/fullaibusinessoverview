function siteUrls(text) {
  const urls = new Set()
  for (const match of text.matchAll(/(?:https?:\/\/|\bwww\.)[^\s<>"'\[\]()]+/gi)) {
    try {
      const url = new URL(match[0].replace(/[.,;!?]+$/, "").replace(/^www\./i, "https://www."))
      if (!url.username && !url.password && url.hostname.includes(".")) urls.add(url.href)
    } catch { /* Skip incomplete links in conversational text. */ }
  }
  return [...urls].slice(0, 5)
}

function hostOf(url) {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, "")
}

function matchesSites(url, domains) {
  if (!URL.canParse(url) || !/^https?:\/\//i.test(url)) return false
  const host = hostOf(url)
  return !domains.length || domains.some((domain) => host === domain || host.endsWith("." + domain))
}

module.exports = { siteUrls, hostOf, matchesSites }
