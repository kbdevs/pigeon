import { el } from "../dom"
import { icon } from "../icons"
import { initials } from "../people"

export function validSenderIconPath(path: string | null | undefined): path is string {
  return typeof path === "string" && (
    /^\/sender-icons\/[a-z0-9-]{1,64}\.png$/.test(path) ||
    /^\/api\/sender-icon\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(path)
  )
}

/** How a logo has to sit in its circle to look the same size as every other one, whatever file the brand ships. */
interface Logo {
  url: string
  /** The artwork has its own background, so it covers the whole circle. */
  fills: boolean
  /** A white logo made for a dark page */
  onDark: boolean
  style: string
}

// One picture per company, for every message it ever sent. A missing one is worth another look after an hour, like on the server.
const logos = new Map<string, Logo | number | Promise<void>>()

/** Artwork on a background of its own is made to be cropped to a circle. Slack’s and Microsoft’s shapes also reach the edge, but between them there is none. */
function hasBackground(art: (x: number, y: number) => boolean, color: (x: number, y: number) => ArrayLike<number>, side: number): boolean {
  const far = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > 110
  const corners = [[2, 2], [side - 3, 2], [2, side - 3], [side - 3, side - 3]].filter(([x, y]) => art(x, y)).map(([x, y]) => color(x, y))
  if (corners.length >= 3 && corners.every((one) => corners.every((other) => !far(one, other)))) return true
  // Rounded corners are empty, so look along the circle instead.
  const circle = Array.from({ length: 72 }, (_, i) => [Math.sin(i / 36 * Math.PI), Math.cos(i / 36 * Math.PI)].map((at) => Math.round(side / 2 - 0.5 + at * side * 0.46)))
  const painted = circle.filter(([x, y]) => art(x, y)).length, jumps = circle.filter(([x, y], i) => { const [u, v] = circle[(i + 1) % circle.length]; return far(color(x, y), color(u, v)) }).length
  if (jumps > 4) return false
  // Three painted sides are enough. A gradient often fades to white on the fourth.
  const edge = Array.from({ length: Math.floor(side * 0.6) }, (_, i) => Math.floor(side / 5) + i)
  const sides = [(n: number) => art(n, 1), (n: number) => art(n, side - 2), (n: number) => art(1, n), (n: number) => art(side - 2, n)].filter((test) => edge.filter(test).length >= edge.length * 0.7).length
  return painted >= circle.length * 0.9 || sides >= 3
}

function measure(url: string, picture: HTMLImageElement, official: boolean): Logo {
  const side = 64, canvas = document.createElement("canvas")
  canvas.width = canvas.height = side
  const context = canvas.getContext("2d", { willReadFrequently: true })
  if (!context) return { url, fills: false, onDark: false, style: "transform: scale(0.8)" }
  // A drawing without a size of its own is a square.
  const own = { width: picture.naturalWidth || side, height: picture.naturalHeight || side }
  const fit = side / Math.max(own.width, own.height), width = own.width * fit, height = own.height * fit
  context.drawImage(picture, (side - width) / 2, (side - height) / 2, width, height)
  const { data } = context.getImageData(0, 0, side, side)
  const alpha = (x: number, y: number) => data[(y * side + x) * 4 + 3]
  // Anything that would vanish on a white circle is margin, not artwork.
  const white = (x: number, y: number) => {
    const at = (y * side + x) * 4, part = data[at + 3] / 255
    return Math.min(data[at], data[at + 1], data[at + 2]) * part + 255 - data[at + 3] > 238
  }
  let solid = 0, visible = 0
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) if (alpha(x, y) > 60) { solid++; if (!white(x, y)) visible++ }
  const onDark = solid > 0 && visible * 20 < solid && solid < side * side * 0.9
  const art = (x: number, y: number) => onDark ? alpha(x, y) > 60 : !white(x, y)

  if (hasBackground(art, (x, y) => data.subarray((y * side + x) * 4, (y * side + x) * 4 + 3), side)) return { url, fills: true, onDark, style: "" }

  let left = side, right = -1, top = side, bottom = -1
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) if (art(x, y)) {
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y)
  }
  if (right < left) return { url, fills: false, onDark, style: "transform: scale(0.8)" }
  const middle = { x: (left + right + 1) / 2, y: (top + bottom + 1) / 2 }
  let reach = 1, wide = 0
  for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) if (art(x, y)) {
    reach = Math.max(reach, Math.hypot(x + 0.5 - middle.x, y + 0.5 - middle.y))
    wide = Math.max(wide, Math.hypot(x + 0.5 - side / 2, y + 0.5 - side / 2))
  }
  // A verified logo is drawn for a circle, with the margin its brand wants. Not every brand checked that.
  if (official && wide < side * 0.48 && Math.abs(own.width / own.height - 1) < 0.03) return { url, fills: true, onDark, style: "" }
  // Every logo gets the same margin, measured to its farthest corner.
  const scale = Math.min(Math.max(0.415 * side / reach, 0.5), 2.4)
  const part = (at: number) => ((0.5 - at / side) * scale * 100).toFixed(1) + "%"
  return { url, fills: false, onDark, style: `transform: translate(${part(middle.x)}, ${part(middle.y)}) scale(${scale.toFixed(3)})` }
}

async function load(key: string, path: string): Promise<void> {
  try {
    const answer = await fetch(path, { credentials: "same-origin", headers: { Accept: "image/svg+xml, image/png, image/jpeg" } })
    if (!answer.ok) throw new Error()
    const picture = new Image()
    const file = await answer.blob()
    picture.src = URL.createObjectURL(file)
    await picture.decode()
    logos.set(key, measure(picture.src, picture, file.type === "image/svg+xml"))
  } catch {
    logos.set(key, Date.now())
  }
  // Fill in the circles that are waiting. The next refresh finds them the way it would draw them.
  for (const node of document.querySelectorAll<HTMLElement>(".avatar[data-logo]")) {
    if (node.dataset.logo === key) node.replaceWith(circle(key, node.dataset.name ?? "", node.getAttribute("style")))
  }
}

function circle(key: string | null, name: string, style: string | null): HTMLElement {
  const logo = key ? logos.get(key) : undefined, waiting = key !== null && (logo === undefined || logo instanceof Promise)
  const found = typeof logo === "object" && !(logo instanceof Promise) ? logo : null, letters = initials(name)
  return el("span", { class: `avatar${found ? found.onDark ? " is-logo is-dark" : " is-logo" : ""}`, "aria-hidden": "true", style: style ?? undefined,
    dataset: { ...(key ? { logo: key } : {}), name } },
    found ? el("img", { src: found.url, alt: "", decoding: "sync", draggable: "false", class: found.fills ? "fills" : undefined, style: found.style || undefined })
      : waiting ? null : letters || icon("mailUnread", 15))
}

// Muted colors that are easy to tell apart on a dark page. Yellows turn to mud there, so there are none.
const HUES = [18, 42, 140, 160, 185, 210, 235, 258, 282, 305, 330, 352]

/** The same address always gets the same color, so people are easy to recognize. */
function hue(address: string): number {
  let sum = 0x811c9dc5
  for (const letter of address.trim().toLowerCase()) sum = Math.imul(sum ^ letter.codePointAt(0)!, 0x01000193)
  sum ^= sum >>> 15
  return HUES[(sum >>> 0) % HUES.length]
}

/** A sender’s own logo, or the initials of a person. */
export function avatar(person: { path?: string | null; address?: string | null; name: string; size?: number }): HTMLElement {
  const { path, address, name, size } = person, style = `--hue: ${hue(address || name)}${size ? `; --side: ${size}px` : ""}`
  if (!validSenderIconPath(path)) return circle(null, name, style)
  // Behind Hide My Email, every company writes from the same Apple domain.
  const from = address?.toLowerCase() ?? "", key = path.startsWith("/api/") ? (from.includes("_at_") ? from : from.split("@")[1]) || path : path
  const known = logos.get(key)
  if (known === undefined || (typeof known === "number" && Date.now() - known > 3_600_000)) logos.set(key, load(key, path))
  return circle(key, name, style)
}

/** Another person may sign in next. */
export function forgetLogos(): void {
  for (const logo of logos.values()) if (typeof logo === "object" && !(logo instanceof Promise)) URL.revokeObjectURL(logo.url)
  logos.clear()
}
