export type Child = Node | string | number | false | null | undefined

type Handler = (ev: Event) => unknown

const handlers = new WeakMap<EventTarget, Map<string, Handler>>()
const memos = new WeakMap<Node, unknown[]>()
const rendered = new WeakSet<Node>()

// Every element listens with this one function, so `patch` can swap the handler and keep the element.
function dispatch(ev: Event): void {
  handlers.get(ev.currentTarget!)?.get(ev.type)?.(ev)
}

function listen(node: EventTarget, type: string, handler: Handler): void {
  let own = handlers.get(node)
  if (!own) handlers.set(node, (own = new Map()))
  own.set(type, handler)
  node.addEventListener(type, dispatch)
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, unknown> | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      if (k === "class" || k === "className") {
        node.className = String(v)
      } else if (k === "style" && typeof v === "string") {
        node.setAttribute("style", v)
      } else if (k === "dataset" && typeof v === "object") {
        for (const [dk, dv] of Object.entries(v as Record<string, string>)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = dv
        }
      } else if (k.startsWith("on") && typeof v === "function") {
        listen(node, k.slice(2).toLowerCase(), v as Handler)
      } else if (k === "value" && "defaultValue" in node) {
        // The browser keeps this apart from what someone types, and `patch` needs both.
        node.defaultValue = String(v)
      } else if (k === "value" && "value" in node) {
        ;(node as HTMLSelectElement).value = String(v)
      } else if (k === "checked" && "defaultChecked" in node) {
        node.defaultChecked = Boolean(v)
      } else if (k === "disabled" && "disabled" in node) {
        ;(node as HTMLButtonElement).disabled = Boolean(v)
      } else if (v === true) {
        node.setAttribute(k, "")
      } else {
        node.setAttribute(k, String(v))
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)))
    } else {
      node.appendChild(child)
    }
  }
  return node
}

export function clear(node: Element): void {
  while (node.firstChild) node.removeChild(node.firstChild)
}

/** `patch` leaves this element alone for as long as it is made from the same things. */
export function memo<T extends Element>(node: T, ...madeFrom: unknown[]): T {
  memos.set(node, madeFrom)
  return node
}

const built = new Map<string, HTMLElement>()

/** Builds an element once. While it is on the page and made from the same things, a refresh does not even build it to compare. */
export function kept(key: string, madeFrom: unknown[], build: () => HTMLElement): HTMLElement {
  const known = built.get(key), from = known && memos.get(known)
  if (known?.isConnected && from?.length === madeFrom.length && madeFrom.every((value, i) => value === from[i])) {
    const stub = document.createElement(known.localName)
    stub.className = known.className
    stub.dataset.key = key
    return memo(stub, ...madeFrom)
  }
  for (const [name, node] of built) if (built.size > 40 && !node.isConnected) built.delete(name)
  const node = build()
  node.dataset.key = key
  built.set(key, node)
  return memo(node, ...madeFrom)
}

function isField(node: Node): node is HTMLInputElement | HTMLTextAreaElement {
  return node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
}

// Two elements stand for the same thing when their tag, `data-key` and first class agree. Other classes are states.
function alike(a: Node, b: Node): boolean {
  if (a.nodeName !== b.nodeName) return false
  return !(a instanceof HTMLElement) || !(b instanceof HTMLElement) ||
    a.dataset.key === b.dataset.key && a.classList[0] === b.classList[0]
}

/**
 * Makes `old` look like `next` and returns the node that is on the page afterwards.
 *
 * What did not change is not touched. Pictures, an open email, typed text, focus, a selection and scroll positions
 * all survive a refresh, and nothing blinks. The same goes for what a browser extension adds to a text field.
 *
 * Handlers move over, but most of `next` never reaches the page. A handler has to use `ev.currentTarget`,
 * not an element from the function that made it.
 */
export function patch(old: ChildNode, next: Element): ChildNode {
  for (const node of [next, ...next.querySelectorAll("*")]) rendered.add(node)
  return merge(old, next)
}

function merge(old: ChildNode, next: ChildNode): ChildNode {
  const had = memos.get(old), has = memos.get(next)
  const elements = old instanceof HTMLElement && next instanceof HTMLElement
  const same = had || has ? had?.length === has?.length && !!has?.every((value, i) => value === had?.[i])
    : elements ? alike(old, next) : old.isEqualNode(next)
  if (!same) {
    old.replaceWith(next)
    return next
  }
  if (elements && !had) {
    // Look at the field first. The text of a textarea is a child, and children move over.
    const field = isField(old) ? old : null
    const { value, defaultValue, checked, defaultChecked } = next as HTMLInputElement
    // What someone typed stays, unless the page now asks for something else than before.
    const refill = field && field.defaultValue !== defaultValue && field.value !== value
    const recheck = field instanceof HTMLInputElement && field.defaultChecked !== defaultChecked
    patchAttributes(old, next)
    patchHandlers(old, next)
    patchChildren(old, next)
    if (refill) field.value = value
    if (recheck) field.checked = checked
  }
  return old
}

function patchAttributes(old: HTMLElement, next: HTMLElement): void {
  for (const name of old.getAttributeNames()) {
    const theirs = isField(old) && /^(?:style|data-)/.test(name)
    if (!next.hasAttribute(name) && !theirs) old.removeAttribute(name)
  }
  for (const { name, value } of Array.from(next.attributes)) if (old.getAttribute(name) !== value) old.setAttribute(name, value)
}

function patchHandlers(old: HTMLElement, next: HTMLElement): void {
  const wanted = handlers.get(next)
  handlers.get(old)?.clear()
  wanted?.forEach((handler, type) => listen(old, type, handler))
}

function patchChildren(old: HTMLElement, next: HTMLElement): void {
  const all = Array.from(old.childNodes)
  const nextToField = all.some((node) => isField(node) && rendered.has(node))
  const theirs = new Set<Node>(nextToField ? all.filter((node) => node instanceof Element && !rendered.has(node)) : [])
  const ours = (node: ChildNode | null) => {
    while (node && theirs.has(node)) node = node.nextSibling
    return node
  }
  const left = all.filter((node) => !theirs.has(node))
  const pairs = Array.from(next.childNodes, (child) => {
    const i = left.findIndex((node) => alike(node, child))
    return { child, match: i < 0 ? null : left.splice(i, 1)[0] }
  })
  // Take out what is gone first. The rest is then in order already and does not have to move.
  for (const node of left) node.remove()
  let place = ours(old.firstChild)
  for (const { child, match } of pairs) {
    if (match && match === place) place = ours(place.nextSibling)
    else old.insertBefore(match ?? child, place)
    if (match) merge(match, child)
  }
}

export const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)

export function keycaps(keys: string[], className = ""): HTMLElement {
  return el(
    "span",
    { class: `keycaps ${className}`.trim(), "aria-hidden": "true" },
    ...keys.map((k) => el("kbd", { class: "keycap" }, k)),
  )
}

export function modSymbol(): string {
  return IS_MAC ? "⌘" : "Ctrl"
}

export function shiftSymbol(): string {
  return IS_MAC ? "⇧" : "Shift"
}

export function enterSymbol(): string {
  return IS_MAC ? "↩" : "Enter"
}
