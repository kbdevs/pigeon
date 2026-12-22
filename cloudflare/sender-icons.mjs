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
  if (domain === "google.com") return "/sender-icons/google.png"
  return "/api/sender-icon/" + row.id
}

// Read the size from the file itself. A header can claim anything.
function imageType(data, len) {
  const small = sides => sides.every(n => n >= 12 && n <= 256)
  if (len >= 33 && data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a &&
      data.getUint32(8) === 13 && data.getUint32(12) === 0x49484452)
    return small([data.getUint32(16), data.getUint32(20)]) ? "image/png" : null
  if (len < 12 || data.getUint16(0) !== 0xffd8) return null
  for (let at = 2; at + 9 < len && data.getUint8(at) === 0xff; at += 2 + data.getUint16(at + 2)) {
    const marker = data.getUint8(at + 1)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return small([data.getUint16(at + 5), data.getUint16(at + 7)]) ? "image/jpeg" : null
  }
  return null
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
  if (response.status !== 200 || !/^image\/(?:png|jpeg)(?:$|;)/i.test(response.headers.get("content-type") || "") ||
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
  const type = imageType(new DataView(bytes.buffer), len)
  return type && { type, bytes: bytes.slice(0, len) }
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
  const icon = await entry.value
  if (!icon) return missing()
  return new Response(icon.bytes, { headers: { "content-type": icon.type, "cache-control": "private, no-store",
    "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" } })
}
