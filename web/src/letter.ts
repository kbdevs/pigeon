import { isTrackingImage, safeHref } from "./sanitize"

// How an email is shown. Words from a person sit on the page in the app’s own type. Only a designed email, such as a
// newsletter, keeps its colors and gets a sheet of paper. Everything under a reply is folded away.

/** Where the earlier conversation starts. “wraps” holds only the quote, “starts” runs to the end of the message. */
export function quoteMark(node: Element): "wraps" | "starts" | null {
  const tag = node.localName
  if (["gmail_quote", "yahoo_quoted", "protonmail_quote", "zmail_extra"].some((name) => node.classList.contains(name))) return "wraps"
  if (tag === "blockquote" && node.getAttribute("type") === "cite") return "wraps"
  if (["appendonsend", "divRplyFwdMsg", "OLK_SRC_BODY_SECTION", "mail-editor-reference-message-container"].includes(node.id)) return "starts"
  // Outlook for Windows and Mac
  return tag === "div" && /border-top:\s*solid\s*#(?:E1E1E1|B5C4DF)\s+1\.0pt/i.test(node.getAttribute("style") ?? "") ? "starts" : null
}

export function isForward(text: string): boolean {
  return /-{2,}\s*forwarded message|begin forwarded message:/i.test(text.slice(0, 400))
}

const hidden = (style: string) => /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\s*(?:;|$)/i.test(style)

/** Outlook and Gmail put font styles on ordinary letters. That alone does not make one a designed email. */
export function isDesigned(body: Element): boolean {
  for (const node of body.querySelectorAll("table, center, img, a[style], [style]")) {
    const style = node.getAttribute("style") ?? ""
    if (hidden(style)) continue
    if (node.localName === "img") {
      const src = node.getAttribute("src") ?? ""
      if (src && !isTrackingImage(node, src)) return true
      continue
    }
    if (node.localName === "table" || node.localName === "center") return true
    if (/(?:^|;)\s*(?:background-image|max-width|display\s*:\s*(?:flex|grid))\b/i.test(style)) return true
    if (node.localName === "a" && /background|border-radius/i.test(style)) return true
  }
  return false
}

const DROP = new Set(["script", "style", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "input", "button",
  "select", "textarea", "svg", "math", "link", "meta", "base", "title", "head", "template", "audio", "video", "source", "canvas", "map", "area"])
const KEEP: Record<string, string> = { p: "p", div: "div", br: "br", hr: "hr", h1: "h3", h2: "h3", h3: "h3", h4: "h4", h5: "h4", h6: "h4",
  strong: "strong", b: "strong", em: "em", i: "em", u: "u", s: "s", strike: "s", del: "s", code: "code", pre: "pre", blockquote: "blockquote",
  ul: "ul", ol: "ol", li: "li", sub: "sub", sup: "sup" }

export interface Words {
  text: DocumentFragment
  /** The conversation under a reply */
  earlier: DocumentFragment | null
}

/** A letter without its fonts, sizes and colors. Built from new elements, so nothing from the email itself reaches the page. */
export function wordsOf(body: Element, folds: boolean): Words {
  const text = document.createDocumentFragment(), earlier = document.createDocumentFragment()
  let rest = false, said = false

  function visit(from: Node, to: Node, folded: boolean): void {
    if (from.nodeType === Node.TEXT_NODE) {
      const value = from.textContent ?? ""
      if (value.trim()) said = true
      if (value) to.appendChild(document.createTextNode(value))
      return
    }
    if (!(from instanceof Element) || DROP.has(from.localName) || from.hasAttribute("hidden") || hidden(from.getAttribute("style") ?? "")) return
    if (folds && !folded) {
      const mark = quoteMark(from)
      // A message that starts with a quote is nothing but that quote.
      if (mark && !said && !rest) folded = true
      else if (rest || (mark && !isForward(from.textContent ?? ""))) {
        if (mark === "starts") rest = true
        const part = document.createElement("div")
        children(from, part, true)
        earlier.appendChild(part)
        return
      }
    }
    if (from.localName === "a") {
      const href = safeHref(from.getAttribute("href"))
      if (href) {
        const link = document.createElement("a")
        link.href = href
        if (!/^(?:mailto|tel):/i.test(href)) {
          link.target = "_blank"
          link.rel = "noopener noreferrer nofollow"
        }
        children(from, link, folded)
        to.appendChild(link)
        return
      }
    }
    const tag = KEEP[from.localName]
    if (!tag) return children(from, to, folded)
    const node = document.createElement(tag)
    const dir = from.getAttribute("dir")
    if (dir === "rtl" || dir === "auto") node.setAttribute("dir", dir)
    children(from, node, folded)
    to.appendChild(node)
  }

  function children(from: Node, to: Node, folded: boolean): void {
    for (const child of from.childNodes) visit(child, to, folded)
  }

  children(body, text, false)
  trimEnd(text)
  trimEnd(earlier)
  return { text, earlier: earlier.textContent?.trim() ? earlier : null }
}

/** Mail programs leave empty lines behind, above a signature or the quote. */
function trimEnd(node: Node): void {
  while (node.lastChild && !node.lastChild.textContent?.trim()) {
    if (node.lastChild instanceof Element && node.lastChild.localName === "hr") return
    node.lastChild.remove()
  }
  if (node.lastChild instanceof Element) trimEnd(node.lastChild)
}

function startsEarlierMail(lines: string[], at: number, lastOwn: number): boolean {
  const line = lines[at].trim()
  // Long names wrap the attribution over a second or third line.
  if (line.startsWith("On ") && /^\s*On .{6,240}?\bwrote:/.test(lines.slice(at, at + 3).join(" "))) return true
  if (/^-{2,}\s*original message\s*-{2,}$/i.test(line)) return true
  if (line.startsWith("From:")) {
    const header = lines.slice(at, at + 5)
    return header.some((part) => /^\s*(?:Sent|Date):/.test(part)) && header.some((part) => /^\s*To:/.test(part))
  }
  // A quote that runs to the end is history. A quote with an answer below it is part of the reply.
  return line.startsWith(">") && at > lastOwn
}

/** Splits a plain-text reply from the conversation underneath it. A message that only forwards something has nothing to split. */
export function splitReply(source: string): { text: string; earlier: string } {
  const lines = source.replace(/\r\n?/g, "\n").split("\n")
  let lastOwn = lines.length - 1
  while (lastOwn >= 0 && (!lines[lastOwn].trim() || lines[lastOwn].trim().startsWith(">"))) lastOwn--
  for (let at = 1; at < lines.length; at++) {
    if (!startsEarlierMail(lines, at, lastOwn)) continue
    const text = lines.slice(0, at).join("\n").trim()
    return text ? { text, earlier: lines.slice(at).join("\n").trim() } : { text: source, earlier: "" }
  }
  return { text: source, earlier: "" }
}

/** The first words of a message, without tracking links, picture names or the reply underneath. */
export function previewOf(raw: string, subject = ""): string {
  // Newsletters pad the preview with characters nobody can see.
  let text = raw.replace(/[\u034F\u00AD\u180E\u200B\u200C\u200E\u200F\u2060\uFEFF\u2007\u202A-\u202E]/g, "")
    // The server cuts a preview at a fixed length, so a closing bracket can be missing.
    .replace(/\[(?:image|cid|logo)\b[^\]]*(?:\]|$)/gi, " ")
    .replace(/<(?:mailto:|https?:\/\/)[^>\s]*(?:>|$)/gi, " ")
    .replace(/\(\s*(?:https?:\/\/|www\.)[^\s)]*\s*(?:\)|$)/gi, " ")
    .replace(/\s+/g, " ").replace(/\s+([,.;!?])/g, "$1")
  const reply = text.search(/\s(?:On (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? |On [A-Z][a-z]{2} \d{1,2}, \d{4}|-{2,} ?(?:Original Message|Forwarded message)|From: .{3,120}?Sent: )/)
  if (reply >= 0) text = text.slice(0, reply)
  if (subject && text.length > subject.length && text.toLowerCase().startsWith(subject.toLowerCase())) text = text.slice(subject.length)
  return text.replace(/^[ |·•\-–—:]+|[ |·•\-–—:]+$/g, "")
}
