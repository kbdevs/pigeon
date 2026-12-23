import type { Actions } from "../actions"
import { phone } from "../compose"
import { el } from "../dom"
import { fmtCount, fmtRowTime, spacedCode } from "../format"
import { icon, type IconName } from "../icons"
import { previewOf } from "../letter"
import { accountLabel, nameOf } from "../people"
import { CATEGORIES, draftCursorId, isDraftsScope, isInboxScope, placeTitle, threadCursorId, visibleThreads } from "../state"
import type { AppState, Category, ConvKey, DraftRowData, ThreadRow } from "../types"
import { avatar } from "./avatar"
import { mailPreview } from "./mailDisplay"
import { openMenu, type MenuEntry } from "./menu"

let lastPointerX = -1
let lastPointerY = -1

function onRowPointerMove(ev: PointerEvent, id: string, actions: Actions): void {
  if (ev.pointerType === "touch" || (ev.clientX === lastPointerX && ev.clientY === lastPointerY)) return
  lastPointerX = ev.clientX
  lastPointerY = ev.clientY
  actions.setCursor(id)
}

export interface RenderListOptions {
  activeKey?: string | null
  tag?: "main" | "section" | "div"
}

// Categories

export const CATEGORY_ICONS: Record<string, IconName> = { primary: "personCircle", transactions: "receipt", updates: "bell", promotions: "tag", all: "inbox" }

/** Where mail belongs is the owner’s call. The sorter learns from every move. */
export function categoryEntries(current: Category | null, move: (to: Category) => void): MenuEntry[] {
  return CATEGORIES.map((name) => ({ label: name, checked: name === current, run: () => { if (name !== current) move(name) } }))
}

/** Someone drags mail onto a filter to move it there. */
const DRAGGED = "application/x-pigeon-mail"

export const dragsMail = (ev: DragEvent): boolean => !!ev.dataTransfer?.types.includes(DRAGGED)

export function draggedMail(ev: DragEvent): ConvKey[] {
  try { return JSON.parse(ev.dataTransfer?.getData(DRAGGED) ?? "[]") as ConvKey[] } catch { return [] }
}

function startDrag(ev: DragEvent, keys: ConvKey[]): void {
  if (!ev.dataTransfer) return
  ev.dataTransfer.effectAllowed = "move"
  ev.dataTransfer.setData(DRAGGED, JSON.stringify(keys))
  const note = document.body.appendChild(el("div", { class: "drag-note" }, icon("mailUnread", 15), keys.length === 1 ? "1 message" : `${keys.length} messages`))
  ev.dataTransfer.setDragImage(note, -10, 14)
  window.setTimeout(() => note.remove())
}

// Rows

/** What a click with the right mouse button offers, for one message or for everything that is selected. */
function openRowMenu(ev: MouseEvent, item: ThreadRow, state: AppState, actions: Actions): void {
  ev.preventDefault()
  const id = threadCursorId(item.key), many = state.selected.size > 1 && state.selected.has(id)
  const keys = many ? actions.selectedKeys() : [item.key], { unread, starred } = item.facts, { key } = item
  actions.setCursor(id)
  openMenu({ x: ev.clientX, y: ev.clientY }, many ? `${keys.length} messages` : item.facts.subject || "Message", [
    ...(many ? [`${keys.length} selected`] : [
      { label: "Reply", icon: "reply" as const, keys: ["R"], run: () => actions.startDraft("Reply", { row: item }) },
      { label: "Forward", icon: "forward" as const, keys: ["F"], run: () => actions.startDraft("Forward", { row: item }) },
      { label: "Draft with AI", icon: "sparkles" as const, keys: ["D"], run: () => actions.startDraft("Reply", { row: item, ai: true }) }, null,
    ]),
    { label: "Archive", icon: "archive", keys: ["E"], run: () => actions.archive(keys) },
    { label: "Move to Trash", icon: "trash", keys: ["#"], run: () => actions.trash(keys) },
    { label: unread ? "Mark as read" : "Mark as unread", icon: unread ? "mailOpen" : "mailUnread", keys: ["U"], run: () => actions.setRead(keys, unread) },
    ...(many ? [] : [{ label: starred ? "Remove star" : "Star", icon: starred ? "starFilled" as const : "star" as const, keys: ["S"], run: () => actions.toggleStar(key, starred) }]),
    "Change category",
    ...categoryEntries(many ? null : (item.facts.category as Category | null), (to) => actions.file(keys, to)),
  ])
}

function threadRow(item: ThreadRow, state: AppState, actions: Actions, activeKey: string | null, several: boolean, now: number): HTMLElement {
  const { facts, key } = item, id = threadCursorId(key), account = state.dir?.accounts.find((a) => a.info.id === key.account)
  const sender = item.participants || facts.sender || facts.sender_address || "Unknown sender", subject = facts.subject || "No subject"
  // Codes stop working within minutes, so the list only offers one while it is new.
  const code = now - facts.date < 3_600_000 ? item.signin?.code : undefined
  const cursor = state.cursorKey === id, selected = state.selected.has(id), reading = activeKey === id
  const draft = state.draftRows.some((row) => row.conversation === key.id) || state.composers.some((c) => c.parent?.id === key.id && c.body.trim())

  return el("div", {
    class: `mail-row${facts.unread ? " is-unread" : ""}${cursor ? " is-cursor" : ""}${reading ? " is-reading" : ""}${selected ? " is-selected" : ""}`,
    role: "row", "aria-selected": String(selected || cursor), "aria-current": reading ? "true" : undefined, dataset: { key: id }, draggable: "true",
    onPointermove: (ev: PointerEvent) => onRowPointerMove(ev, id, actions),
    onFocusin: () => actions.setCursor(id),
    onClick: (ev: MouseEvent) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey) actions.select(id, ev.shiftKey)
      else actions.openThread(item)
    },
    onContextmenu: (ev: MouseEvent) => openRowMenu(ev, item, state, actions),
    onDragstart: (ev: DragEvent) => startDrag(ev, selected ? actions.selectedKeys() : [key]),
  },
  facts.unread ? el("span", { class: "unread-dot" }, el("span", { class: "sr-only" }, "Unread")) : null,
  el("button", {
    class: "row-check", type: "button", tabindex: "-1", role: "checkbox", "aria-checked": String(selected), "aria-label": `Select ${subject}`,
    onClick: (ev: MouseEvent) => {
      ev.stopPropagation()
      actions.select(id, ev.shiftKey)
    },
  }, avatar({ path: facts.sender_icon, address: facts.sender_address, name: sender }), icon("check", 15)),
  el("div", { class: "row-sender", role: "gridcell" },
    el("button", { class: "row-sender-name", type: "button", dir: "auto", title: facts.sender_address || sender, "aria-label": `Open ${subject} · ${sender}` }, sender),
    draft ? el("span", { class: "row-draft" }, "Draft") : null),
  el("div", { class: "row-main", role: "gridcell" },
    el("span", { class: "row-subject", dir: "auto" }, mailPreview(subject)),
    facts.preview && !code ? el("span", { class: "row-preview", dir: "auto" }, mailPreview(previewOf(facts.preview, facts.subject))) : null,
    code ? el("button", {
      class: "code is-small", type: "button", "aria-label": `Copy code ${code}`, dataset: { tip: "Copy code" },
      onClick: (ev: MouseEvent) => {
        ev.stopPropagation()
        // Whoever took the code is done with the message.
        if (facts.unread) actions.setRead([key], true)
        actions.copyCode(code)
      },
    }, el("span", { class: "code-digits" }, spacedCode(code)), icon("copy", 13)) : null),
  several && account ? el("div", { class: "row-account", role: "gridcell", title: account.info.address }, el("bdi", { dir: "ltr" }, accountLabel(account.info.address))) : null,
  el("div", { class: "row-end", role: "gridcell" },
    facts.attachment ? el("span", { role: "img", "aria-label": "Attachment" }, icon("paperclip", 14)) : null,
    facts.starred ? el("span", { class: "is-lit", role: "img", "aria-label": "Starred" }, icon("starFilled", 14)) : null,
    el("time", { class: "row-time" }, fmtRowTime(facts.date, state.view?.clock ?? null, state.searchQuery === null))),
  cursor ? rowTools(state, actions, id) : null)
}

/** The buttons of the row under the pointer. In a long list they would be most of the page. */
export function rowTools(state: AppState, actions: Actions, id: string): HTMLElement | null {
  if (phone()) return null
  const tool = (name: string, symbol: IconName, keys: string, run: () => void) => el("button", {
    class: "icon-btn", type: "button", tabindex: "-1", "aria-label": name, dataset: { tip: name, ...(keys ? { keys } : {}) }, onClick: run }, icon(symbol, 17))
  const tools = (...buttons: HTMLElement[]) => el("div", { class: "row-tools", onClick: (ev: MouseEvent) => ev.stopPropagation() }, ...buttons)
  const draft = id.startsWith("draft:") ? state.draftRows.find((row) => draftCursorId(row.id) === id) : null
  if (draft) return tools(tool("Discard draft", "trash", "", () => actions.discardDraftRow(draft)))
  const item = visibleThreads(state).find((other) => threadCursorId(other.key) === id)
  if (!item) return null
  const { key, facts } = item
  return tools(tool("Archive", "archive", "E", () => actions.archive([key])), tool("Move to Trash", "trash", "#", () => actions.trash([key])),
    tool(facts.unread ? "Mark as read" : "Mark as unread", facts.unread ? "mailOpen" : "mailUnread", "U", () => actions.setRead([key], facts.unread)),
    tool(facts.starred ? "Remove star" : "Star", facts.starred ? "starFilled" : "star", "S", () => actions.toggleStar(key, facts.starred)))
}

function draftRow(item: DraftRowData, state: AppState, actions: Actions, several: boolean): HTMLElement {
  const id = draftCursorId(item.id), account = state.dir?.accounts.find((a) => a.info.id === item.account), cursor = state.cursorKey === id
  const to = item.to.map((address) => nameOf(address) ?? address).join(", "), subject = item.subject || "No subject"
  return el("div", {
    class: `mail-row is-draft${cursor ? " is-cursor" : ""}${state.composers.some((c) => c.draft?.id === item.id) ? " is-reading" : ""}`, role: "row", "aria-selected": String(cursor), dataset: { key: id },
    onPointermove: (ev: PointerEvent) => onRowPointerMove(ev, id, actions), onFocusin: () => actions.setCursor(id), onClick: () => actions.openDraftRow(item),
  },
  el("span", { class: "row-check" }, el("span", { class: "avatar", "aria-hidden": "true" }, icon("compose", 14))),
  el("div", { class: "row-sender", role: "gridcell" }, el("button", { class: "row-sender-name", type: "button", dir: "auto", "aria-label": `Open draft ${subject}` }, to || "No recipients")),
  el("div", { class: "row-main", role: "gridcell" }, el("span", { class: "row-subject", dir: "auto" }, subject), item.preview ? el("span", { class: "row-preview", dir: "auto" }, mailPreview(item.preview)) : null),
  several && account ? el("div", { class: "row-account", role: "gridcell", title: account.info.address }, el("bdi", { dir: "ltr" }, accountLabel(account.info.address))) : null,
  el("div", { class: "row-end", role: "gridcell" }, el("time", { class: "row-time" }, fmtRowTime(item.date, state.view?.clock ?? null))),
  cursor ? rowTools(state, actions, id) : null)
}

/** Mail grouped by age. Today needs no title. */
export function sectionOf(date: number, now: number): string {
  const day = (ms: number) => { const d = new Date(ms); return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000) }
  const days = day(now) - day(date)
  if (days <= 0) return ""
  if (days === 1) return "Yesterday"
  if (days < 7) return "Last 7 days"
  const then = new Date(date)
  return then.toLocaleDateString("en-US", { month: "long", ...(then.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) })
}

export function nest(title: string, detail = "", action: { label: string; run: () => void } | null = null): HTMLElement {
  return el("div", { class: "nest" }, el("img", { class: "nest-bird", src: "/pigeon.webp", alt: "", width: 132, height: 132 }),
    el("p", { class: "nest-title" }, title), detail ? el("p", { class: "nest-detail" }, detail) : null,
    action ? el("button", { class: "pill", type: "button", onClick: action.run }, action.label) : null)
}

function emptyList(state: AppState, actions: Actions): HTMLElement {
  const accounts = state.dir?.accounts ?? []
  if (state.searchQuery !== null) return nest(`No matches for “${state.searchQuery}”`, "Search covers the sender, subject and first lines of synced mail.")
  if (isDraftsScope(state)) return nest("No drafts", "A message you start and close is saved here.")
  if (!accounts.length) return nest("Add your first account", "Mail from every account arrives in one inbox.", { label: "Add account", run: () => actions.openAddAccount() })
  if (state.scope === "@starred") return nest("No starred mail", "Star a message to keep it here.")
  if (state.scope === "@inboxes" && accounts.every((a) => a.in_inbox === false)) return nest("Every account is off", "Turn one on in Settings to see its mail here.", { label: "Open Settings", run: () => actions.openSettings("accounts") })
  const tab = state.view?.tabs.find((other) => other.id === (state.tab ?? state.view?.active_tab)), name = tab && tab.id !== "all" ? tab.name : ""
  if (state.prefs.unreadOnly) return nest(name ? `Nothing unread in ${name}` : "No unread mail", "", { label: "Show read mail too", run: () => actions.toggleUnreadOnly() })
  if (name) return nest(`Nothing in ${name}`, "Mail that isn’t sorted yet is in All Mail.", { label: "Show All Mail", run: () => actions.selectTab("all") })
  return nest("No mail yet", "New messages appear here as they arrive.")
}

export function renderList(state: AppState, actions: Actions, opts: RenderListOptions = {}): HTMLElement {
  const { activeKey = null, tag = "main" } = opts, tray = el(tag, { class: "tray" }), searching = state.searchQuery !== null, drafts = isDraftsScope(state)
  const threads = searching ? state.searchHits.map((hit) => hit.row) : state.rows.flatMap((row) => ("Thread" in row ? [row.Thread] : []))
  const saved = drafts && !searching ? state.draftRows.filter((row) => !actions.hidesDraft(row.id)) : []

  if (state.listError && !state.loadingList) {
    tray.append(nest(searching ? "Couldn’t search" : "Couldn’t load your mail", state.listError, { label: "Try again", run: () => actions.tryAgain() }))
    return tray
  }
  if (!threads.length && !saved.length) {
    tray.append(state.loadingList || !state.dir ? el("p", { class: "list-wait" }, searching ? "Searching…" : "Loading…") : emptyList(state, actions))
    return tray
  }

  const now = Date.now(), several = (state.dir?.accounts.length ?? 0) > 1 && (searching || !state.dir?.boxes.some((box) => box.id === state.scope))
  const scroll = el("div", {
    class: `list-scroll${state.selected.size ? " is-selecting" : ""}`,
    // Another mailbox, filter or search starts at the top. The same one stays where it is.
    dataset: { key: [state.scope, state.tab, state.searchQuery, state.prefs.unreadOnly].join("\x1f") },
    role: "grid", "aria-label": placeTitle(state), "aria-multiselectable": "true",
    onKeydown: (ev: KeyboardEvent) => {
      // Let Enter activate a focused row button before the global cursor handler.
      if (!(ev.target instanceof HTMLButtonElement)) return
      if (ev.key === "Enter") ev.stopPropagation()
      if (["j", "k", "ArrowUp", "ArrowDown"].includes(ev.key)) ev.target.blur()
    },
    onClick: (ev: MouseEvent) => { if (ev.target === ev.currentTarget) actions.setCursor(null) },
    onScroll: (ev: Event) => {
      const list = ev.currentTarget as HTMLElement
      if (list.scrollHeight - list.scrollTop - list.clientHeight < 900) actions.loadMore()
    },
  })
  for (const row of saved) scroll.append(draftRow(row, state, actions, several))
  let last = ""
  for (const item of drafts && !searching ? [] : threads) {
    const section = searching || !item.facts.date ? last : sectionOf(item.facts.date, now)
    if (section && section !== last) scroll.append(el("h2", { class: "day-heading", dataset: { key: section } }, section))
    last = section
    scroll.append(threadRow(item, state, actions, activeKey, several, now))
  }
  if (searching ? state.searchNext : state.nextCursor) {
    scroll.append(el("div", { class: "list-footer" }, state.moreFailed
      ? el("button", { class: "pill", type: "button", onClick: () => actions.loadMore(true) }, "Couldn’t load more. Try again") : el("span", null, "Loading more…")))
  }
  tray.append(scroll)
  return tray
}

// The line above the list

/** What can happen to everything that is selected. It takes the place of the filters. */
export function selectionBar(state: AppState, actions: Actions): HTMLElement {
  const keys = actions.selectedKeys(), all = state.rows.length + state.searchHits.length
  const unread = (state.searchQuery !== null ? state.searchHits.map((hit) => hit.row) : state.rows.flatMap((row) => ("Thread" in row ? [row.Thread] : [])))
    .some((item) => state.selected.has(threadCursorId(item.key)) && item.facts.unread)
  const tool = (name: string, symbol: IconName, hint: string, run: (ev: MouseEvent) => void) => el("button", { class: "icon-btn", type: "button", "aria-label": name, dataset: { tip: name, keys: hint }, onClick: run }, icon(symbol, 18))
  return el("div", { class: "selection-bar", role: "toolbar", "aria-label": "Selected messages" },
    tool("Clear selection", "close", "Esc", () => actions.clearSelection()),
    el("span", { class: "selection-count", role: "status" }, `${fmtCount(keys.length)} selected`),
    tool("Archive", "archive", "E", () => actions.archive(keys)), tool("Move to Trash", "trash", "#", () => actions.trash(keys)),
    tool(unread ? "Mark as read" : "Mark as unread", unread ? "mailOpen" : "mailUnread", "U", () => actions.setRead(keys, unread)),
    tool("Change category", "tag", "V", (ev) => openMenu(ev.currentTarget as HTMLElement, "Change category", categoryEntries(null, (to) => actions.file(keys, to)))),
    keys.length < all ? el("button", { class: "text-btn", type: "button", onClick: () => actions.selectAll() }, "Select all") : null)
}

export function unreadSwitch(state: AppState, actions: Actions): HTMLElement | null {
  if (state.searchQuery !== null || !isInboxScope(state)) return null
  const on = state.prefs.unreadOnly
  return el("button", { class: `pill is-switch${on ? " is-on" : ""}`, type: "button", "aria-label": "Unread only", "aria-pressed": String(on), dataset: { tip: on ? "Show read mail too" : "Show only unread mail" }, onClick: () => actions.toggleUnreadOnly() }, icon("funnel", 18), el("span", null, "Unread"))
}

export function searchBar(state: AppState, actions: Actions): HTMLElement {
  return el("div", { class: "search-bar" }, icon("search", 16),
    el("input", {
      class: "search-bar-input", type: "search", value: state.searchQuery ?? "", placeholder: "Search mail", "aria-label": "Search mail", autocomplete: "off",
      onKeydown: (ev: KeyboardEvent) => {
        const field = ev.currentTarget as HTMLInputElement
        if (ev.key === "Enter") {
          ev.preventDefault()
          // The arrow keys go to the results next.
          field.blur()
          actions.runSearch(field.value)
        } else if (ev.key === "Escape") {
          ev.preventDefault()
          actions.exitSearch()
        }
      },
    }),
    el("span", { class: "search-bar-count" }, state.loadingList ? "Searching…" : `${fmtCount(state.searchTotal)} ${state.searchTotal === 1 ? "result" : "results"}`),
    el("button", { class: "icon-btn", type: "button", "aria-label": "Clear search", dataset: { tip: "Clear search", keys: "Esc" }, onClick: () => actions.exitSearch() }, icon("close", 17)))
}
