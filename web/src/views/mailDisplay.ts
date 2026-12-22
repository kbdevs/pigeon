import { el } from "../dom"

export function validSenderIconPath(path: string | null | undefined): path is string {
  return typeof path === "string" && (
    /^\/sender-icons\/[a-z0-9-]{1,64}\.png$/.test(path) ||
    /^\/api\/sender-icon\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(path)
  )
}

// Pictures that would not load, and when. The server looks for a missing one again after an hour too.
const broken = new Map<string, number>()

export function senderIcon(path?: string | null): HTMLElement {
  const fallback = el("span", { class: "sender-silhouette" })
  const wrap = el("span", { class: "sender-icon is-fallback", "aria-hidden": "true" }, fallback)
  if (!validSenderIconPath(path) || Date.now() - (broken.get(path) ?? 0) < 3_600_000) return wrap
  const image = el("img", {
    class: "sender-image",
    src: path,
    alt: "",
    onError: (ev: Event) => {
      const picture = ev.currentTarget as HTMLElement
      broken.set(path, Date.now())
      picture.parentElement?.classList.add("is-fallback")
      picture.remove()
    },
  })
  wrap.classList.remove("is-fallback")
  wrap.appendChild(image)
  return wrap
}

const WEB_ADDRESS = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/gi

function shortAddress(raw: string, destination = raw): string {
  const short = raw.length <= 42 && !raw.includes("?")
  if (short && raw === destination) return raw
  try {
    const url = new URL(destination)
    if (url.protocol !== "https:" && url.protocol !== "http:") return raw
    if (short && url.host === new URL(raw).host) return raw
    return `${url.host}/…`
  } catch {
    // A truncated preview may end before the host.
  }
  return raw
}

export function mailPreview(text: string): string {
  return text.replace(WEB_ADDRESS, (raw) => shortAddress(raw))
}

// Work on text nodes after sanitization. Never parse a message a second time.
export function compactMessageLinks(fragment: DocumentFragment): DocumentFragment {
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (!/https?:\/\//i.test(node.data)) continue
    const parent = node.parentElement?.closest("a")
    if (parent) {
      // A sender may show a different address from the link destination.
      node.data = node.data.replace(WEB_ADDRESS, (raw) => shortAddress(raw, parent.href || raw))
      if (parent.href) parent.title = parent.href
      continue
    }
    // Rich mail can contain bare addresses outside links.
    let start = 0
    for (const match of node.data.matchAll(WEB_ADDRESS)) {
      const raw = match[0]
      const label = shortAddress(raw)
      if (label === raw) continue
      const link = raw.length <= 4096
        ? el("a", { href: raw, title: raw, target: "_blank", rel: "noopener noreferrer nofollow" }, label)
        : el("span", { title: raw }, label)
      node.before(node.data.slice(start, match.index), link)
      start = match.index + raw.length
    }
    if (start) node.data = node.data.slice(start)
  }
  return fragment
}
