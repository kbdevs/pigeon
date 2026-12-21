import { icon } from "./icons"

export interface SanitizeResult {
  fragment: DocumentFragment
  blockedImages: number
  trackersRemoved: number
  remoteImages: Map<HTMLImageElement, string>
  styles: string[]
  body: HTMLElement
  designed: boolean
}

// Keep the inbox policy in place. Only an explicit click uses the separate,
// empty document whose own policy permits HTTPS images.
export const emailFrameDocument = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer"></head><body></body></html>`

export function renderHtmlFrame(clean: SanitizeResult, loadImages: boolean): HTMLIFrameElement {
  const frame = document.createElement("iframe")
  frame.className = "msg-html-frame"
  frame.title = "Email message"
  frame.setAttribute("sandbox", "allow-same-origin allow-popups allow-popups-to-escape-sandbox")
  frame.referrerPolicy = "no-referrer"
  if (loadImages) frame.src = "/mail-images"
  else frame.srcdoc = emailFrameDocument
  frame.addEventListener("load", () => {
    const doc = frame.contentDocument
    if (!doc?.body) return
    const body = doc.body
    const defaults = clean.designed ? "color-scheme: light; background:white; color:#181818" : "color-scheme:dark; color:#eee"
    const style = doc.createElement("style")
    style.textContent = `
      html { ${defaults}; overflow: hidden; -webkit-text-size-adjust: 100% }
      body { margin: 0; display: flow-root; font: 16px/1.5 system-ui,sans-serif; overflow-wrap: anywhere }
      img { max-width: 100% !important; height: auto !important }
      table { max-width: 100% !important; min-width: 0 !important }
      pre { white-space: pre-wrap }
      .img-chip { display: inline-flex; align-items: center; gap: 4px; font-size: .85em }
    `
    doc.head.appendChild(style)
    for (const css of clean.styles) {
      const sheet = doc.createElement("style")
      sheet.textContent = css
      doc.head.appendChild(sheet)
    }
    for (const name of ["dir", "bgcolor", "style", "class", "lang"]) {
      const value = clean.body.getAttribute(name)
      if (value) body.setAttribute(name, name === "style" ? safeInlineStyle(value) : value)
    }
    // Move the allowed nodes once. Never parse a sanitized message a second time.
    body.replaceChildren(clean.fragment)
    // A click in the email moves keyboard focus into the frame.
    doc.addEventListener("keydown", event => {
      if (!event.isTrusted || event.isComposing || event.key === "Enter") return
      if (!frame.dispatchEvent(new KeyboardEvent("keydown", event))) event.preventDefault()
    })
    if (loadImages) {
      for (const [image, src] of clean.remoteImages) image.src = src
    }
    const resize = () => {
      const width = doc.documentElement.clientWidth
      if (!width) return
      body.style.zoom = "1"
      if (body.scrollWidth > width + 1) {
        for (const element of body.querySelectorAll<HTMLElement>("table, div, td, img")) {
          if (element.offsetWidth > width) {
            element.style.setProperty("min-width", "0", "important")
            element.style.setProperty("width", "100%", "important")
          }
        }
      }
      const zoom = Math.min(1, width / Math.max(1, body.scrollWidth))
      body.style.zoom = String(zoom)
      const bounds = body.getBoundingClientRect()
      const height = Math.ceil(Math.max(bounds.bottom, bounds.top + body.scrollHeight * zoom))
      frame.style.height = `${Math.min(150000, Math.max(1, height))}px`
    }
    resize()
    new ResizeObserver(resize).observe(body)
    body.addEventListener("load", resize, true)
  }, { once: true })
  return frame
}

const ALLOWED_TAGS = new Set([
  "p", "div", "span", "br", "hr",
  "h1", "h2", "h3", "h4", "h5", "h6",
  "strong", "b", "em", "i", "u", "s", "del", "ins",
  "sub", "sup", "small", "mark", "code", "pre", "blockquote",
  "ul", "ol", "li", "dl", "dt", "dd",
  "a", "img", "font", "section", "header", "main", "footer", "article",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
  "figure", "figcaption", "abbr", "cite", "q", "address", "center",
])

const DROP_SUBTREE = new Set([
  "script", "style", "noscript", "iframe", "frame", "frameset",
  "object", "embed", "applet", "form", "input", "button", "select",
  "textarea", "svg", "math", "link", "meta", "base", "title", "head",
  "template", "audio", "video", "source", "canvas", "map", "area",
])

const SAFE_DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i

const TRACKER_URL =
  /(\/open(?:\b|[.?/])|\/track(?:ing|er|s)?(?:\b|[.?/])|\/pixel(?:\b|[.?/])|\/beacon(?:\b|[.?/])|[/_-](?:o|t|p|spacer|blank|pixel|1x1)\.gif|sendgrid\.net\/wf\/open|list-manage\.com\/track|mailchimp|mailtrack|hubspot|hs-analytics|mixpanel|doubleclick|google-analytics|mandrillapp\.com\/track|postmarkapp\.com\/.*open|mailgun\.org\/o\/|amazonses\.com\/.*open|customeriomail\.com\/e\/o\/|klclick|awstrack\.me\/I0)/i

function safeHref(raw: string | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 4096) return null
  if (trimmed.startsWith("#")) return null
  try {
    const u = new URL(trimmed, "https://invalid.local")
    if (trimmed.startsWith("mailto:") || /^tel:[+\d().\-\s;,#*]{3,64}$/i.test(trimmed)) return trimmed
    if (u.protocol === "http:" || u.protocol === "https:") {
      if (u.username || u.password) return null
      // Reject relative URLs that got resolved against invalid.local
      if (!/^https?:\/\//i.test(trimmed) && !trimmed.startsWith("//")) return null
      return u.href
    }
    return null
  } catch {
    return null
  }
}

function parseDim(val: string | null): number | null {
  if (!val) return null
  const m = val.trim().match(/^(\d+(?:\.\d+)?)\s*(?:px)?$/i)
  return m ? Number(m[1]) : null
}

export function safeInlineStyle(raw: string): string {
  return raw.split(";").map((rule) => rule.trim()).filter((rule) => {
    const colon = rule.indexOf(":")
    if (colon <= 0) return false
    const property = rule.slice(0, colon).trim().toLowerCase()
    const value = rule.slice(colon + 1).trim()
    return /^[a-z-]+$/.test(property) && !!value &&
      !/(?:url\s*\(|expression\s*\(|@import|behavior\s*:|-moz-binding)/i.test(rule)
  }).join(";")
}

function isHiddenStyle(style: string): boolean {
  return (
    /display\s*:\s*none/i.test(style) ||
    /visibility\s*:\s*hidden/i.test(style) ||
    /opacity\s*:\s*0(?:\.0+)?\s*(?:;|$)/i.test(style) ||
    /(?:^|;)\s*(?:width|height)\s*:\s*[01](?:\.0+)?px/i.test(style)
  )
}

function isTrackingImage(el: Element, src: string): boolean {
  const w = parseDim(el.getAttribute("width"))
  const h = parseDim(el.getAttribute("height"))
  if ((w !== null && w <= 2) || (h !== null && h <= 2)) return true
  const style = el.getAttribute("style") || ""
  if (style && isHiddenStyle(style)) return true
  if (src && TRACKER_URL.test(src)) return true
  return false
}

export function sanitizeHtml(html: string, loadImages = false): SanitizeResult {
  // A detached HTML document has no browsing context or resource loader.
  const doc = document.implementation.createHTMLDocument("")
  doc.documentElement.innerHTML = html
  const out = document.createDocumentFragment()
  const remoteImages = new Map<HTMLImageElement, string>()
  const styles = Array.from(doc.querySelectorAll("style"), sheet => sheet.textContent || "")
  const designed = !!(styles.length || doc.querySelector("table, img, font, [bgcolor], [style]"))
  let blockedImages = 0
  let trackersRemoved = 0

  function walk(srcNode: Node, dstParent: Node): void {
    if (srcNode.nodeType === Node.TEXT_NODE) {
      const text = srcNode.textContent ?? ""
      if (text) dstParent.appendChild(document.createTextNode(text))
      return
    }
    if (srcNode.nodeType !== Node.ELEMENT_NODE) return

    const el = srcNode as Element
    const tag = el.tagName.toLowerCase()
    if (DROP_SUBTREE.has(tag)) return

    const rawStyle = el.getAttribute("style") || ""
    if (rawStyle && (/display\s*:\s*none/i.test(rawStyle) || /visibility\s*:\s*hidden/i.test(rawStyle))) {
      // Check if hidden container holds a tracking pixel
      const imgs = el.querySelectorAll("img")
      for (const im of imgs) {
        const s = im.getAttribute("src") || ""
        if (s && !SAFE_DATA_IMAGE.test(s)) trackersRemoved += 1
      }
      return
    }

    if (tag === "img") {
      const src = (el.getAttribute("src") || "").trim()
      const srcset = (el.getAttribute("srcset") || "").trim()
      const alt = (el.getAttribute("alt") || "").trim()

      const embedded = SAFE_DATA_IMAGE.test(src)
      if (!embedded && isTrackingImage(el, src || srcset)) {
        trackersRemoved += 1
        return
      }
      const remote = !embedded && safeHref(src)
      if (embedded || (remote && remote.startsWith("https://"))) {
        const img = document.createElement("img")
        img.addEventListener("error", () => img.replaceWith(alt))
        if (embedded) img.src = src
        else if (remote) remoteImages.set(img, remote)
        if (alt) img.alt = alt
        img.className = el.getAttribute("class") || ""
        for (const dimension of ["width", "height"] as const) {
          const value = parseDim(el.getAttribute(dimension))
          if (value !== null && value > 0 && value <= 4096) img.setAttribute(dimension, String(value))
        }
        const safeStyle = safeInlineStyle(el.getAttribute("style") || "")
        if (safeStyle) img.setAttribute("style", safeStyle)
        img.decoding = "async"
        img.referrerPolicy = "no-referrer"
        if (embedded || loadImages) {
          dstParent.appendChild(img)
          return
        }
      }

      if (src || srcset) {
        blockedImages += 1
        if (alt.length >= 2) {
          const chip = document.createElement("span")
          chip.className = "img-chip"
          chip.appendChild(icon("image", 13))
          chip.appendChild(document.createTextNode(alt.slice(0, 120)))
          dstParent.appendChild(chip)
        }
      }
      return
    }

    if (!ALLOWED_TAGS.has(tag)) {
      for (const child of Array.from(el.childNodes)) walk(child, dstParent)
      return
    }

    const dst = document.createElement(tag)
    for (const attr of ["class", "id", "dir", "lang", "align", "aria-label"]) {
      const value = el.getAttribute(attr)
      if (value) dst.setAttribute(attr, value)
    }
    if (tag === "font") {
      for (const attr of ["face", "color", "size"]) {
        const value = el.getAttribute(attr)
        if (value) dst.setAttribute(attr, value)
      }
    }

    if (tag === "a") {
      const href = safeHref(el.getAttribute("href"))
      if (href) {
        dst.setAttribute("href", href)
        if (!href.startsWith("mailto:") && !href.startsWith("tel:")) {
          dst.setAttribute("target", "_blank")
          dst.setAttribute("rel", "noopener noreferrer nofollow")
        }
      }
    } else if (tag === "td" || tag === "th") {
      const cs = el.getAttribute("colspan")
      const rs = el.getAttribute("rowspan")
      if (cs && /^\d{1,2}$/.test(cs)) dst.setAttribute("colspan", cs)
      if (rs && /^\d{1,2}$/.test(rs)) dst.setAttribute("rowspan", rs)
    } else if (tag === "ol") {
      const start = el.getAttribute("start")
      if (start && /^\d{1,5}$/.test(start)) dst.setAttribute("start", start)
    }

    if (["table", "thead", "tbody", "tfoot", "tr", "th", "td"].includes(tag)) {
      for (const attr of ["valign", "width", "height", "bgcolor", "border", "cellpadding", "cellspacing"]) {
        const value = el.getAttribute(attr)?.trim()
        if (!value || value.length > 32) continue
        if (attr === "valign" && /^(top|middle|bottom|baseline)$/i.test(value)) dst.setAttribute(attr, value)
        else if ((attr === "width" || attr === "height") && /^(?:\d{1,4}(?:px)?|\d{1,3}%)$/i.test(value)) dst.setAttribute(attr, value)
        else if (attr === "bgcolor" && /^[#a-z0-9(),.%\s-]+$/i.test(value)) dst.setAttribute(attr, value)
        else if (["border", "cellpadding", "cellspacing"].includes(attr) && /^\d{1,3}$/.test(value)) dst.setAttribute(attr, value)
      }
    }

    const title = el.getAttribute("title")
    if (title && title.length <= 240) dst.setAttribute("title", title)
    const safeStyle = safeInlineStyle(rawStyle)
    if (safeStyle) dst.setAttribute("style", safeStyle)

    for (const child of Array.from(el.childNodes)) walk(child, dst)
    dstParent.appendChild(dst)
  }

  for (const child of Array.from(doc.body.childNodes)) walk(child, out)
  return { fragment: out, blockedImages, trackersRemoved, remoteImages, styles, body: doc.body, designed }
}

const URL_RE = /\b(https?:\/\/[^\s<>"')\]]+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g

export function renderPlainText(text: string): DocumentFragment {
  const frag = document.createDocumentFragment()
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  let i = 0
  while (i < lines.length) {
    if (lines[i].startsWith(">")) {
      const qLines: string[] = []
      while (i < lines.length && lines[i].startsWith(">")) {
        qLines.push(lines[i].replace(/^>\s?/, ""))
        i += 1
      }
      const bq = document.createElement("blockquote")
      bq.appendChild(renderPlainText(qLines.join("\n")))
      frag.appendChild(bq)
      continue
    }
    const pLines: string[] = []
    while (i < lines.length && !lines[i].startsWith(">") && lines[i].trim() !== "") {
      pLines.push(lines[i])
      i += 1
    }
    if (pLines.length > 0) {
      const p = document.createElement("p")
      pLines.forEach((line, idx) => {
        if (idx > 0) p.appendChild(document.createElement("br"))
        appendLinkified(p, line)
      })
      frag.appendChild(p)
    }
    while (i < lines.length && lines[i].trim() === "") i += 1
  }
  return frag
}

function appendLinkified(parent: Node, line: string): void {
  URL_RE.lastIndex = 0
  let last = 0
  let m: RegExpExecArray | null
  while ((m = URL_RE.exec(line)) !== null) {
    if (m.index > last) parent.appendChild(document.createTextNode(line.slice(last, m.index)))
    let raw = m[0]
    let trail = ""
    while (/[.,;:!?)]$/.test(raw) && (raw.endsWith(")") ? !raw.includes("(") : true)) {
      trail = raw.slice(-1) + trail
      raw = raw.slice(0, -1)
    }
    const isMail = !/^https?:\/\//i.test(raw)
    const a = document.createElement("a")
    a.href = isMail ? `mailto:${raw}` : raw
    a.textContent = raw
    if (!isMail) {
      a.target = "_blank"
      a.rel = "noopener noreferrer nofollow"
    }
    parent.appendChild(a)
    if (trail) parent.appendChild(document.createTextNode(trail))
    last = m.index + m[0].length
  }
  if (last < line.length) parent.appendChild(document.createTextNode(line.slice(last)))
}

// OTP sign-in code extraction (mirrors client/code_strip.blood spirit; skips sent & impostor)
const SIGNIN_INTENT =
  /\b(verification code|verify|security code|sign[- ]?in|log[- ]?in|one[- ]?time|otp|passcode|two[- ]?factor|2fa|authentication code|confirm your|login code|access code)\b/i

const CODE_CANDIDATE =
  /(?:code(?:\s+is)?|pin(?:\s+is)?|otp(?:\s+is)?|passcode(?:\s+is)?|enter|use)\s*[:#-]?\s*\b([0-9]{4,8}|[0-9]{3}-[0-9]{3}|[A-Z0-9]{4}-[A-Z0-9]{4})\b/i

const STANDALONE_CODE = /^\s*([0-9]{4,8}|[0-9]{3}[\s-][0-9]{3})\s*$/m

const EXCLUDE_YEAR = /^(19|20)\d{2}$/

export function extractOtpCode(subject: string, text: string, fromMe: boolean, impostor: unknown): string | null {
  if (fromMe || impostor) return null
  const combined = `${subject}\n${text.slice(0, 2000)}`
  if (!SIGNIN_INTENT.test(combined)) return null
  const direct = combined.match(CODE_CANDIDATE)
  if (direct && !EXCLUDE_YEAR.test(direct[1])) return direct[1]
  const line = text.slice(0, 1200).match(STANDALONE_CODE)
  if (line && !EXCLUDE_YEAR.test(line[1])) return line[1].replace(/\s+/g, "")
  const subj = subject.match(/\b([0-9]{4,8})\b/)
  if (subj && !EXCLUDE_YEAR.test(subj[1])) return subj[1]
  return null
}

// Mailbox validation and sender alias normalization/matching (mirrors libs/post/identities.blood)
const MAILBOX_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i

export function isValidMailbox(raw: string): boolean {
  const s = raw.trim()
  if (s.length < 5 || s.length > 320 || s.includes("..")) return false
  return MAILBOX_RE.test(s)
}

function aliasDomainOk(dom: string): boolean {
  if (dom.length < 3 || dom.length > 253) return false
  if (dom.startsWith(".") || dom.endsWith(".") || dom.includes("*") || dom.includes("..")) return false
  if (!dom.includes(".")) return false
  return isValidMailbox(`a@${dom}`)
}

export function normalizeSenderAlias(raw: string): string | null {
  const s = raw.trim().toLowerCase()
  if (!s || s.length > 256) return null
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c <= 32 || c === 127) return null
  }
  if (s.startsWith("*@*.")) return aliasDomainOk(s.slice(4)) ? s : null
  if (s.startsWith("*@")) return aliasDomainOk(s.slice(2)) ? s : null
  if (s.includes("*") || !isValidMailbox(s)) return null
  return s
}

export function senderAliasKind(pattern: string): string {
  if (pattern.startsWith("*@*.")) return "Subdomain wildcard"
  if (pattern.startsWith("*@")) return "Domain catch-all"
  return "Exact alias"
}

export function senderAliasMatches(pattern: string, address: string): boolean {
  if (!pattern || !isValidMailbox(address)) return false
  const p = pattern.toLowerCase()
  const a = address.trim().toLowerCase()
  const at = a.lastIndexOf("@")
  if (at <= 0) return false
  const dom = a.slice(at + 1)
  if (p.startsWith("*@*.")) {
    const suffix = p.slice(4)
    return dom.length > suffix.length + 1 && dom.endsWith(`.${suffix}`)
  }
  if (p.startsWith("*@")) {
    return dom === p.slice(2)
  }
  return a === p
}

export function parseRecipientInput(raw: string): string[] {
  return raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  const t = text.toLowerCase()
  if (t === q) return 0
  if (t.startsWith(q)) return 1
  const exactIdx = t.indexOf(q)
  if (exactIdx !== -1) {
    const boundary = exactIdx === 0 || /[\s/_.-]/.test(t[exactIdx - 1])
    return (boundary ? 2 : 4) + exactIdx * 0.01
  }
  // Multi-word queries: every token must appear as a substring
  const parts = q.split(/\s+/).filter(Boolean)
  if (parts.length > 1) {
    let total = 5
    for (const part of parts) {
      const idx = t.indexOf(part)
      if (idx === -1) return null
      total += /[\s/_.-]/.test(t[idx - 1] || " ") ? 0.5 : 1.5
    }
    return total
  }
  // Single-token: match only at word-start initials or tight consecutive runs (max 1 gap, <= 3 skipped chars)
  const words = t.split(/[\s/_.-]+/).filter(Boolean)
  if (q.length >= 2 && words.length >= q.length) {
    let wi = 0
    for (let qi = 0; qi < q.length; qi++) {
      while (wi < words.length && words[wi][0] !== q[qi]) wi++
      if (wi >= words.length) break
      wi++
      if (qi === q.length - 1) return 6
    }
  }
  return null
}

export function keywordScore(query: string, keywords: string): number | null {
  const q = query.trim().toLowerCase()
  if (!q || !keywords) return null
  const words = keywords.toLowerCase().split(/\s+/).filter(Boolean)
  for (const w of words) {
    if (w === q) return 7
    if (w.startsWith(q) && q.length >= 2) return 8
  }
  return null
}
