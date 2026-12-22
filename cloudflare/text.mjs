// Marketing mail pads its first line with characters nobody can see, often as raw HTML entities.
const named = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", zwnj: "", zwj: "", shy: "", ndash: "–", mdash: "—",
  hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", copy: "©", reg: "®", trade: "™" }
const invisible = /[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b\u200c\u200e\u200f\u2060\u3164\ufeff]/g
const limit = 170

export function tidy(text) {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,6}));/gi, (whole, decimal, hex, name) => {
    if (name) return named[name.toLowerCase()] ?? whole
    const code = decimal ? Number(decimal) : parseInt(hex, 16)
    return code > 31 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : " "
  }).replace(invisible, "").replace(/\s+/g, " ").trim()
}

export const preview = text => tidy(String(text || "").slice(0, 8000)).slice(0, limit)

// Older versions saved previews as they came, with the last entity sometimes cut in half.
export function savedPreview(text) {
  const saved = String(text || "")
  return tidy(saved.length < limit ? saved : saved.replace(/&[#\w]{0,7}$/, ""))
}

// Mail with no plain text part still needs a preview, for the list and for the sorter. Each element starts a new line.
export async function visibleText(html) {
  let text = "", hidden = 0
  const add = more => { if (!hidden && text.length < 8000) text += more }
  try {
    await new HTMLRewriter()
      .on("*", { element: () => { if (!text.endsWith("\n")) add("\n") } })
      .on("style, script, title", { element(tag) { hidden++; tag.onEndTag(() => { hidden-- }) } })
      .onDocument({ text: chunk => add(chunk.text) })
      .transform(new Response(html)).arrayBuffer()
    return text
  } catch { return roughText(html) }
}

// HTMLRewriter gives up on some broken markup, such as a style inside a select. That must not stop the mail around it.
export function roughText(html) {
  const lower = html.toLowerCase()
  let text = "", at = 0
  while (at < html.length && text.length < 8000) {
    const open = html.indexOf("<", at)
    if (open < 0) return text + html.slice(at, at + 8000)
    text += html.slice(at, open)
    if (!text.endsWith("\n")) text += "\n"
    const name = /^<(style|script|title|!--)/.exec(lower.slice(open, open + 8))?.[1]
    const end = name === "!--" ? lower.indexOf("-->", open) : name ? lower.indexOf("</" + name, open) : open
    const close = end < 0 ? -1 : html.indexOf(">", end)
    if (close < 0) return text
    at = close + 1
  }
  return text
}
