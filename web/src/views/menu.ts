import { el, keycaps } from "../dom"
import { icon, type IconName } from "../icons"

export interface MenuItem {
  label: string
  detail?: string
  icon?: IconName
  keys?: string[]
  /** Part of a choice. The current one gets a check mark. */
  checked?: boolean
  run: () => void
}

/** Text is a title for what follows. Null is a line between two groups. */
export type MenuEntry = MenuItem | string | null

const slot = document.body.appendChild(el("div", { id: "menu-slot" }))
let opener: HTMLElement | null = null
let finish: (() => void) | null = null

export function closeMenu(refocus = false): void {
  finish?.()
  finish = null
  slot.replaceChildren()
  opener?.setAttribute("aria-expanded", "false")
  if (refocus) opener?.focus({ preventScroll: true })
  opener = null
}

export const menuOpen = (): boolean => slot.childElementCount > 0

/** Opens at a button, or where someone clicked with the right mouse button. Selecting the button again closes it. */
export function openMenu(at: HTMLElement | { x: number; y: number }, label: string, entries: MenuEntry[], side: "start" | "end" = "start"): void {
  const trigger = at instanceof HTMLElement ? at : null
  const again = trigger !== null && trigger === opener
  closeMenu()
  if (again) return
  opener = trigger
  trigger?.setAttribute("aria-expanded", "true")

  const items: HTMLButtonElement[] = []
  const menu = el("div", { class: `menu${trigger ? " is-anchored" : ""}`, role: "menu", "aria-label": label, tabindex: "-1" },
    ...entries.map((entry) => {
      if (entry === null) return el("div", { class: "menu-line", role: "separator" })
      if (typeof entry === "string") return el("div", { class: "menu-title", role: "presentation" }, entry)
      const item = el("button", {
        class: "menu-item", type: "button", tabindex: "-1", role: entry.checked === undefined ? "menuitem" : "menuitemradio",
        "aria-checked": entry.checked === undefined ? undefined : String(entry.checked),
        onClick: () => {
          closeMenu(true)
          entry.run()
        },
        onPointermove: (ev: PointerEvent) => { if (ev.pointerType !== "touch") (ev.currentTarget as HTMLElement).focus({ preventScroll: true }) },
      },
      entry.checked !== undefined ? el("span", { class: "menu-check" }, entry.checked ? icon("check", 15) : null) : entry.icon ? icon(entry.icon, 16) : null,
      el("span", { class: "menu-label" }, entry.label, entry.detail ? el("span", { class: "menu-detail" }, entry.detail) : null),
      entry.keys ? keycaps(entry.keys) : null)
      items.push(item)
      return item
    }))
  slot.replaceChildren(menu)

  // Below the button if it fits, above it if not, and never past the edge of the window.
  const box = trigger?.getBoundingClientRect() ?? null, { offsetWidth: width, offsetHeight: height } = menu, edge = 8
  const anchor = box ?? (at as { x: number; y: number })
  const left = box ? (side === "end" ? box.right - width : box.left) : anchor.x
  const below = box ? box.bottom + 6 : anchor.y, above = box ? box.top - 6 - height : anchor.y - height
  const up = below + height > window.innerHeight - edge && above >= edge
  const x = Math.max(edge, Math.min(left, window.innerWidth - width - edge)), y = up ? above : Math.max(edge, Math.min(below, window.innerHeight - height - edge))
  menu.style.left = `${x}px`
  menu.style.top = `${y}px`
  if (box) menu.style.transformOrigin = `${Math.round(box.left + box.width / 2 - x)}px ${up ? "100%" : "0"}`

  const outside = (ev: Event) => { if (!menu.contains(ev.target as Node) && !(trigger?.contains(ev.target as Node))) closeMenu() }
  const away = () => closeMenu()
  const keys = (ev: KeyboardEvent) => {
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    const go = (to: number) => items[(to + items.length) % items.length]?.focus()
    if (ev.key === "Escape") closeMenu(true)
    else if (ev.key === "Tab") closeMenu(true)
    else if (ev.key === "ArrowDown") go(index + 1)
    else if (ev.key === "ArrowUp") go(index < 0 ? -1 : index - 1)
    else if (ev.key === "Home") go(0)
    else if (ev.key === "End") go(-1)
    else if (ev.key === "Enter" || ev.key === " ") {
      if (index < 0) return
      items[index].click()
    } else if (ev.key.length === 1 && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
      const after = [...items.slice(index + 1), ...items.slice(0, index + 1)]
      after.find((item) => item.textContent?.trim().toLowerCase().startsWith(ev.key.toLowerCase()))?.focus()
    } else return
    // The open menu owns the keyboard. Nothing behind it may answer.
    ev.preventDefault()
    ev.stopPropagation()
  }
  document.addEventListener("pointerdown", outside, true)
  document.addEventListener("keydown", keys, true)
  window.addEventListener("resize", away)
  window.addEventListener("blur", away)
  finish = () => {
    document.removeEventListener("pointerdown", outside, true)
    document.removeEventListener("keydown", keys, true)
    window.removeEventListener("resize", away)
    window.removeEventListener("blur", away)
  }
  ;((trigger && items.find((item) => item.getAttribute("aria-checked") === "true")) || menu).focus({ preventScroll: true })
}

// Names of buttons that only show a picture. The first takes a moment, its neighbors come at once.

let tip: HTMLElement | null = null
let named: HTMLElement | null = null
let timer = 0
let warm = 0

function hideTip(): void {
  window.clearTimeout(timer)
  if (tip) warm = Date.now()
  tip?.remove()
  tip = named = null
}

function showTip(node: HTMLElement): void {
  if (!node.isConnected || !node.dataset.tip) return
  tip?.remove()
  tip = el("div", { class: "tip", role: "presentation" }, node.dataset.tip, node.dataset.keys ? keycaps(node.dataset.keys.split(" ")) : null)
  document.body.append(tip)
  const box = node.getBoundingClientRect(), { offsetWidth: width, offsetHeight: height } = tip
  const below = box.bottom + 7 + height < window.innerHeight
  tip.style.left = `${Math.max(6, Math.min(box.left + box.width / 2 - width / 2, window.innerWidth - width - 6))}px`
  tip.style.top = `${below ? box.bottom + 7 : box.top - 7 - height}px`
}

document.addEventListener("pointerover", (ev) => {
  const node = ev.target instanceof Element ? ev.target.closest<HTMLElement>("[data-tip]") : null
  if (node === named) return
  hideTip()
  if (!node || ev.pointerType === "touch") return
  named = node
  timer = window.setTimeout(() => showTip(node), Date.now() - warm < 300 ? 0 : 450)
})
for (const event of ["pointerdown", "keydown", "scroll", "blur"]) window.addEventListener(event, hideTip, true)
