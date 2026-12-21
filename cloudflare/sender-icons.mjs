import { parse } from "tldts"

const shared = new Set(["gmail.com", "googlemail.com", "icloud.com", "me.com", "mac.com", "hotmail.com", "outlook.com",
  "live.com", "msn.com", "aol.com", "yahoo.com", "protonmail.com", "proton.me", "pm.me", "fastmail.com", "hey.com",
  "yandex.com", "mail.com", "gmx.com", "gmx.de", "qq.com", "example.com", "example.net", "example.org"])

export function senderDomain(address) {
  if (typeof address !== "string" || !/^[^@\s]+@[a-z\d.-]+$/i.test(address)) return null
  const host = address.split("@")[1].toLowerCase()
  const info = parse(host, { allowPrivateDomains: true, extractHostname: false })
  return info.isIcann && !info.isPrivate && !info.isIp && info.domain ? info.domain : null
}

export function senderIcon(row) {
  const domain = senderDomain(row.address)
  if (!domain || shared.has(domain)) return null
  if (domain === "apple.com") {
    const flight = /^testflight(?:[+@._-])/i.test(row.address) || /\bTestFlight\b/i.test(row.sender)
    return flight ? "/sender-icons/testflight.png" : "/sender-icons/apple.png"
  }
  if (domain === "google.com") return "/sender-icons/google.png"
  return "/api/sender-icon/" + row.id
}

// The only remote request is to a fixed favicon index. No SMTP address,
// subdomain, sender-controlled URL, cookies or client headers leave Pigeon.
const cache = new Map()
async function fetchIcon(domain, fetcher) {
  const url = new URL("https://t3.gstatic.com/faviconV2")
  url.search = new URLSearchParams({ client: "SOCIAL", type: "FAVICON", fallback_opts: "TYPE,SIZE,URL",
    url: "https://" + domain, size: "128" })
  const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(3500) })
  const limit = 65536
  if (response.status !== 200 || !/^image\/png(?:$|;)/i.test(response.headers.get("content-type") || "") ||
      Number(response.headers.get("content-length")) > limit || !response.body) return null
  const reader = response.body.getReader()
  const bytes = new Uint8Array(limit)
  let len = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (len + value.length > limit) { await reader.cancel(); return null }
      bytes.set(value, len)
      len += value.length
    }
  } finally { reader.releaseLock() }
  const data = new DataView(bytes.buffer)
  if (len < 33 || data.getUint32(0) !== 0x89504e47 || data.getUint32(4) !== 0x0d0a1a0a ||
      data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452 ||
      [data.getUint32(16), data.getUint32(20)].some(n => n < 12 || n > 256)) return null
  return bytes.slice(0, len)
}

export async function iconResponse(row, fetcher = fetch) {
  const missing = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } })
  if (!row || !senderIcon(row)?.startsWith("/api/sender-icon/")) return missing()
  const domain = senderDomain(row.address)
  const now = Date.now()
  let entry = cache.get(domain)
  if (!entry || now >= entry.until) {
    if (cache.size >= 128) cache.delete(cache.keys().next().value)
    entry = { value: fetchIcon(domain, fetcher).catch(() => null), until: now + 3600000 }
    cache.set(domain, entry)
  }
  const bytes = await entry.value
  if (!bytes) return missing()
  return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "private, no-store",
    "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" } })
}
