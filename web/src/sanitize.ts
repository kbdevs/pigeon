import { icon } from "./icons"
import { isForward, quoteMark } from "./letter"

export interface SanitizeResult {
  fragment: DocumentFragment
  remoteImages: Map<HTMLImageElement, string>
  styles: string[]
  body: HTMLElement
  hasEarlier: boolean
}

// Keep the inbox policy in place. A message with pictures from the web uses the
// separate, empty document whose own policy permits HTTPS images.
export const emailFrameDocument = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer"></head><body></body></html>`

/** A designed email on its own sheet of paper. The page around it is dark, the email never is. */
export function renderHtmlFrame(clean: SanitizeResult, loadImages: boolean, showEarlier = false): HTMLIFrameElement {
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
    const style = doc.createElement("style")
    style.textContent = `
      html { color-scheme: light; background: white; color: #181818; overflow: hidden; -webkit-text-size-adjust: 100% }
      body { margin: 0; display: flow-root; font: 15px/1.5 system-ui,sans-serif; overflow-wrap: anywhere }
      img { max-width: 100% !important; height: auto !important }
      table { max-width: 100% !important; min-width: 0 !important }
      pre { white-space: pre-wrap }
      .img-chip { display: inline-flex; align-items: center; gap: 4px; font-size: .85em }
      html:not([data-earlier]) .pigeon-earlier { display: none !important }
    `
    if (showEarlier) doc.documentElement.dataset.earlier = ""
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
    // A click in the email moves keyboard focus into the frame. Safari runs no listener there, so the page has to take the focus back.
    let hears = false
    doc.addEventListener("pigeon", () => { hears = true }, { once: true })
    doc.dispatchEvent(new Event("pigeon"))
    if (!hears) frame.dataset.silent = ""
    doc.addEventListener("keydown", event => {
      if (!event.isTrusted || event.isComposing || event.key === "Enter") return
      if (!frame.dispatchEvent(new KeyboardEvent("keydown", event))) event.preventDefault()
    })
    doc.addEventListener("click", event => {
      const link = (event.target as Element).closest('a[href^="mailto:"]')
      if (link && !frame.dispatchEvent(new CustomEvent("mail-link", { bubbles: true, cancelable: true, detail: link.getAttribute("href") }))) event.preventDefault()
    })
    if (loadImages) {
      for (const [image, src] of clean.remoteImages) image.src = src
    }
    let placed = false
    const resize = () => {
      const width = doc.documentElement.clientWidth
      if (!width) return
      if (!placed) {
        placed = true
        // A letter without a layout has no margin of its own.
        if (touchesEdge(body)) body.style.padding = "20px 22px 24px"
      }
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

function touchesEdge(body: HTMLElement): boolean {
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT), range = body.ownerDocument.createRange()
  for (let seen = 0; seen < 60 && walker.nextNode();) {
    if (!walker.currentNode.textContent?.trim()) continue
    range.selectNodeContents(walker.currentNode)
    const box = range.getBoundingClientRect()
    if (!box.width) continue
    if (box.left < 8) return true
    seen++
  }
  return false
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

export function safeHref(raw: string | null): string | null {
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

export function isTrackingImage(el: Element, src: string): boolean {
  const w = parseDim(el.getAttribute("width"))
  const h = parseDim(el.getAttribute("height"))
  if ((w !== null && w <= 2) || (h !== null && h <= 2)) return true
  const style = el.getAttribute("style") || ""
  if (style && isHiddenStyle(style)) return true
  if (src && TRACKER_URL.test(src)) return true
  return false
}

/** A detached HTML document has no browsing context or resource loader. */
export function parseEmail(html: string): Document {
  const doc = document.implementation.createHTMLDocument("")
  doc.documentElement.innerHTML = html
  return doc
}

export function sanitizeHtml(html: string, loadImages = false, folds = false): SanitizeResult {
  const doc = parseEmail(html)
  const out = document.createDocumentFragment()
  const remoteImages = new Map<HTMLImageElement, string>()
  const styles = Array.from(doc.querySelectorAll("style"), sheet => sheet.textContent || "")
  let hasEarlier = false, folding = false, rest = false, said = false

  function walk(srcNode: Node, dstParent: Node): void {
    if (srcNode.nodeType === Node.TEXT_NODE) {
      const text = srcNode.textContent ?? ""
      if (text.trim()) said = true
      if (text) dstParent.appendChild(document.createTextNode(text))
      return
    }
    if (srcNode.nodeType !== Node.ELEMENT_NODE) return

    const el = srcNode as Element
    const tag = el.tagName.toLowerCase()
    if (DROP_SUBTREE.has(tag)) return
    if (folds && !folding) {
      const mark = quoteMark(el)
      // A message that starts with a quote is nothing but that quote.
      if (mark && !said && !rest) {
        folding = true
        walk(el, dstParent)
        folding = false
        return
      }
      if (rest || (mark && !isForward(el.textContent ?? ""))) {
        if (mark === "starts") rest = true
        const part = document.createDocumentFragment()
        folding = true
        walk(el, part)
        folding = false
        if (part.textContent?.trim()) hasEarlier = true
        for (const node of Array.from(part.childNodes)) {
          // A cell stays a cell, so the table around it keeps its shape.
          const folded = node instanceof HTMLElement ? node : dstParent.appendChild(document.createElement("span"))
          if (folded !== node) folded.appendChild(node)
          folded.classList.add("pigeon-earlier")
          dstParent.appendChild(folded)
        }
        return
      }
    }

    const rawStyle = el.getAttribute("style") || ""
    if (rawStyle && (/display\s*:\s*none/i.test(rawStyle) || /visibility\s*:\s*hidden/i.test(rawStyle))) return

    if (tag === "img") {
      const src = (el.getAttribute("src") || "").trim()
      const srcset = (el.getAttribute("srcset") || "").trim()
      const alt = (el.getAttribute("alt") || "").trim()

      const embedded = SAFE_DATA_IMAGE.test(src)
      if (!embedded && isTrackingImage(el, src || srcset)) return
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

      if ((src || srcset) && alt.length >= 2) {
        const chip = document.createElement("span")
        chip.className = "img-chip"
        chip.appendChild(icon("image", 13))
        chip.appendChild(document.createTextNode(alt.slice(0, 120)))
        dstParent.appendChild(chip)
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
  return { fragment: out, remoteImages, styles, body: doc.body, hasEarlier }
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
