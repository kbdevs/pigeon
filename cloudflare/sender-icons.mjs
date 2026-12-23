import { parse } from "tldts"

const shared = new Set(["gmail.com", "googlemail.com", "icloud.com", "me.com", "mac.com", "hotmail.com", "outlook.com",
  "live.com", "msn.com", "aol.com", "yahoo.com", "protonmail.com", "proton.me", "pm.me", "fastmail.com", "hey.com",
  "yandex.com", "mail.com", "gmx.com", "gmx.de", "qq.com", "example.com", "example.net", "example.org"])

// Apple’s Hide My Email forwards mail from sales@example.com as sales_at_example_com_x7k2m9p4@icloud.com.
// This is who really wrote. The random part at the end has digits, which tells it from a name a person chose.
const relay = /^(.+)_at_([a-z\d._-]+)@(?:icloud\.com|privaterelay\.appleid\.com|private\.icloud\.com)$/i
export function realAddress(address) {
  const [, name, rest] = typeof address === "string" && address.includes("_at_") && address.match(relay) || []
  const parts = rest?.toLowerCase().split("_") ?? []
  for (let n = parts.length - 1; n > 1; n--) {
    const host = parts.slice(0, n).join("."), info = parse(host, { extractHostname: false })
    if (info.isIcann && info.domain && /^(?=.*\d).{8,}$/.test(parts.slice(n).join(""))) return name + "@" + host
  }
  return address
}

export function senderDomain(address) {
  address = realAddress(address)
  if (typeof address !== "string" || !/^[^@\s]+@[a-z\d.-]+$/i.test(address)) return null
  const host = address.split("@")[1].toLowerCase()
  const info = parse(host, { allowPrivateDomains: true, extractHostname: false })
  return info.isIcann && !info.isPrivate && !info.isIp && info.domain ? info.domain : null
}

// Addresses people get for themselves. This runs over the whole mail list, so it stays a plain lookup.
export function isPersonal(address) {
  const real = String(realAddress(address))
  return shared.has(real.slice(real.lastIndexOf("@") + 1).toLowerCase())
}

export function senderIcon(row) {
  const domain = senderDomain(row.address)
  if (!domain || shared.has(domain)) return null
  if (domain === "apple.com") {
    const flight = /^testflight(?:[+@._-])/i.test(row.address) || /\bTestFlight\b/i.test(row.sender)
    return flight ? "/sender-icons/testflight.png" : "/sender-icons/apple.png"
  }
  if (domain === "google.com" || domain === "slack.com") return "/sender-icons/" + domain.split(".")[0] + ".png"
  return "/api/sender-icon/" + row.id
}

// Read the size from the file itself. A header can claim anything.
function pictureOf(bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), len = bytes.length
  const sized = (type, ...sides) => sides.every(n => n >= 12 && n <= 512) ? { type, bytes, side: Math.min(...sides) } : null
  if (len >= 33 && data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a &&
      data.getUint32(8) === 13 && data.getUint32(12) === 0x49484452)
    return sized("image/png", data.getUint32(16), data.getUint32(20))
  if (len < 12 || data.getUint16(0) !== 0xffd8) return null
  for (let at = 2; at + 9 < len && data.getUint8(at) === 0xff; at += 2 + data.getUint16(at + 2)) {
    const marker = data.getUint8(at + 1)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return sized("image/jpeg", data.getUint16(at + 5), data.getUint16(at + 7))
  }
  return null
}

// Up to `limit` bytes of an answer with the right type. `cut` takes the start of a longer one, otherwise that is too much.
async function load(fetcher, url, { kind, limit, cut = false, ...init }) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(3500),
    // Cloudflare remembers what is public anyway, so a brand hears from Pigeon once a week and not each time someone looks.
    cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 604800, "300-499": 86400, "500-599": 0 } }, ...init })
  if (response.status !== 200 || !kind.test(response.headers.get("content-type") || "") || !response.body ||
      (!cut && Number(response.headers.get("content-length")) > limit)) return null
  const reader = response.body.getReader(), parts = []
  let len = 0
  try {
    while (len < limit || !cut) {
      const { value, done } = await reader.read()
      if (done) break
      if (!cut && len + value.length > limit) { await reader.cancel(); return null }
      parts.push(cut ? value.subarray(0, limit - len) : value)
      len += value.length
    }
    if (cut) await reader.cancel().catch(() => {})
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(Math.min(len, limit))
  let at = 0
  for (const part of parts) { bytes.set(part, at); at += part.length }
  return { bytes, url: response.url || String(url) }
}

const picture = async (fetcher, url, init) => {
  const file = await load(fetcher, url, { kind: /^image\/(?:png|jpeg)(?:$|;)/i, limit: 262144, ...init })
  return file && pictureOf(file.bytes)
}

// The logo that Gmail and Apple Mail show: the brand publishes it in its DNS (BIMI) and proves with a certificate that it owns it.
// Without the certificate anyone could claim any logo.
async function verifiedLogo(domain, fetcher) {
  const answer = await load(fetcher, "https://cloudflare-dns.com/dns-query?type=TXT&name=default._bimi." + domain,
    { kind: /^application\/dns-json/i, limit: 16384, redirect: "error", headers: { accept: "application/dns-json" } })
  const records = answer ? JSON.parse(new TextDecoder().decode(answer.bytes)).Answer ?? [] : []
  const record = records.map(({ data }) => String(data).replace(/"\s*"/g, "").replace(/"/g, "")).find(text => /^\s*v=BIMI1\b/i.test(text)) ?? ""
  const [logo, proof] = ["l", "a"].map(tag => new RegExp(`(?:^|;)\\s*${tag}=\\s*(https://[^\\s;]{4,1000})`, "i").exec(record)?.[1])
  if (!logo || !proof) return null
  const file = await load(fetcher, logo, { kind: /^image\/svg\+xml(?:$|;)/i, limit: 131072, redirect: "error" })
  const drawing = file ? new TextDecoder().decode(file.bytes) : ""
  // A drawing and nothing else: no scripts, no pictures from elsewhere.
  if (!/^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[^]*?-->\s*)*<svg\b/i.test(drawing) ||
      /<(?:script|foreignObject|image|iframe|animate|set|handler|listener)\b|\son[a-z]+\s*=|<!(?:DOCTYPE|ENTITY)|javascript:|@import|(?:href|src)\s*=\s*["']\s*[^#"'\s]|url\(\s*["']?\s*[^#"'\s)]/i.test(drawing)) return null
  return { type: "image/svg+xml", bytes: file.bytes }
}

// The icon phones put on the home screen. Companies draw it large and on a background of its own.
async function websiteIcon(domain, fetcher) {
  const headers = { accept: "text/html", "user-agent": "Mozilla/5.0 (compatible; icon)" }
  const page = await load(fetcher, "https://" + domain + "/", { kind: /^text\/html/i, limit: 196608, cut: true, headers })
  if (!page) return null
  const links = [...new TextDecoder().decode(page.bytes).matchAll(/<link\b[^>]{1,2000}>/gi)].map(([tag]) => {
    const value = name => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)?.slice(1).find(Boolean) ?? ""
    const touch = /apple-touch-icon/i.test(value("rel"))
    return { touch, icon: touch || /(?:^|\s)icon(?:\s|$)/i.test(value("rel")), side: parseInt(value("sizes")) || (touch ? 180 : 0), href: value("href").replaceAll("&amp;", "&") }
  }).filter(link => link.icon && link.side >= 96 && link.side <= 512).sort((a, b) => b.touch - a.touch || b.side - a.side)
  for (const href of [...links.slice(0, 2).map(link => link.href), "/apple-touch-icon.png"]) {
    let url
    try { url = new URL(href, page.url) } catch { continue }
    if (url.protocol !== "https:") continue
    const found = await picture(fetcher, url).catch(() => null)
    if (found) return found
  }
  return null
}

// Google already has an icon of most websites. Only a website it knows is asked for a bigger one.
async function savedIcon(domain, fetcher) {
  const url = new URL("https://t3.gstatic.com/faviconV2")
  url.search = new URLSearchParams({ client: "SOCIAL", type: "FAVICON", fallback_opts: "TYPE,SIZE,URL", url: "https://" + domain, size: "256" })
  const small = await picture(fetcher, url, { redirect: "error" })
  if (!small || small.side >= 120) return small
  const large = await websiteIcon(domain, fetcher).catch(() => null)
  return large && large.side > small.side ? large : small
}

const cache = new Map()

// Only the base domain of a sender leaves Pigeon, never an address, a subdomain, a cookie or anything about the reader.
export async function iconResponse(row, accept = "", fetcher = fetch) {
  const missing = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } })
  if (!row || !senderIcon(row)?.startsWith("/api/sender-icon/")) return missing()
  const domain = senderDomain(row.address)
  const now = Date.now()
  let entry = cache.get(domain)
  if (!entry || now >= entry.until) {
    if (cache.size >= 256) cache.delete(cache.keys().next().value)
    cache.set(domain, entry = { until: now + 3600000 })
  }
  // The iPhone app draws pictures only.
  const drawn = /image\/svg\+xml/i.test(accept) && await (entry.verified ??= verifiedLogo(domain, fetcher).catch(() => null))
  const icon = drawn || await (entry.saved ??= savedIcon(domain, fetcher).catch(() => null))
  if (!icon) return missing()
  return new Response(icon.bytes, { headers: { "content-type": icon.type, "cache-control": "private, no-store", vary: "Accept",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" } })
}
