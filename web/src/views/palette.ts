import type { Actions } from "../actions"
import { phone } from "../compose"
import { el, enterSymbol, keycaps, modSymbol } from "../dom"
import { fmtRowTime } from "../format"
import { icon, type IconName } from "../icons"
import { groupScope } from "../people"
import { fuzzyScore, keywordScore } from "../sanitize"
import { CATEGORIES, groupsInUse, isInboxScope, threadCursorId, visibleThreads } from "../state"
import type { AppState, ThreadRow } from "../types"
import { avatar } from "./avatar"
import { CATEGORY_ICONS } from "./list"
import { mailPreview } from "./mailDisplay"
import { LAYOUTS } from "./shell"

export interface PaletteItem {
  title: string
  detail?: string
  symbol?: IconName
  keys?: string[]
  /** Other words people type for it */
  words?: string
  mail?: ThreadRow
  run: () => void
}

type Section = { name: string; items: PaletteItem[] }

/** The open message, or the one the arrow keys are on. */
function target(state: AppState): ThreadRow | null {
  if (state.screen === "reader" && state.reader) return state.reader.row
  return visibleThreads(state).find((item) => threadCursorId(item.key) === state.cursorKey) ?? null
}

function commands(state: AppState, actions: Actions): Section[] {
  const row = target(state), key = state.screen === "reader" ? state.reader?.key : row?.key, mod = modSymbol(), accounts = state.dir?.accounts ?? []
  const start = (mode: "Reply" | "ReplyAll" | "Forward", ai = false) => actions.startDraft(mode, { row, ai })
  const message: PaletteItem[] = !key ? [] : [
    { title: "Reply", symbol: "reply", keys: ["R"], words: "answer respond", run: () => start("Reply") },
    { title: "Draft with AI", symbol: "sparkles", keys: ["D"], words: "reply answer write generate help", run: () => start("Reply", true) },
    { title: "Reply all", symbol: "replyAll", keys: ["A"], words: "answer everyone", run: () => start("ReplyAll") },
    { title: "Forward", symbol: "forward", keys: ["F"], words: "send pass on", run: () => start("Forward") },
    { title: "Archive", symbol: "archive", keys: ["E"], words: "done", run: () => actions.archive([key]) },
    { title: "Move to Trash", symbol: "trash", keys: ["#"], words: "delete remove bin", run: () => actions.trash([key]) },
    ...(row ? [
      { title: row.facts.starred ? "Remove star" : "Star", symbol: "star" as const, keys: ["S"], words: "flag favorite", run: () => actions.toggleStar(key, row.facts.starred) },
      { title: row.facts.unread ? "Mark as read" : "Mark as unread", symbol: row.facts.unread ? "mailOpen" as const : "mailUnread" as const, keys: ["U"], words: "seen", run: () => actions.setRead([key], row.facts.unread) },
      ...CATEGORIES.filter((name) => name !== row.facts.category).map((name) => ({ title: `Move to ${name}`, symbol: CATEGORY_ICONS[name.toLowerCase()], words: "category change sort file wrong", run: () => actions.file([key], name) })),
    ] : []),
  ]
  const go: PaletteItem[] = [
    { title: "Inbox", symbol: "inbox", words: "home", run: () => actions.openScope("@inboxes") },
    ...(isInboxScope(state) ? (state.view?.tabs ?? []).map((tab) => ({ title: tab.name, symbol: CATEGORY_ICONS[tab.id], words: "filter category", run: () => actions.selectTab(tab.id) })) : []),
    { title: "Starred", symbol: "star", words: "flagged favorites", run: () => actions.openScope("@starred") },
    { title: "Drafts", symbol: "file", words: "saved unsent", run: () => actions.openScope("@drafts") },
    { title: "Tracked", symbol: "eye", words: "opens tracking pixel read", run: () => actions.openSettings("tracked") },
    ...(accounts.length > 1 ? groupsInUse(state).map(({ group }) => ({ title: group, detail: "Every account in this group", symbol: "people" as const, words: "group inbox", run: () => actions.openScope(groupScope(group)) })) : []),
    ...(accounts.length > 1 ? accounts.flatMap((account) => {
      const box = state.dir?.boxes.find((other) => other.account === account.info.id && other.role === "inbox")
      return box ? [{ title: account.info.address, symbol: "inbox" as const, words: "account inbox", run: () => actions.openScope(box.id) }] : []
    }) : []),
  ]
  const app: PaletteItem[] = [
    ...(accounts.length ? [{ title: "New message", symbol: "compose" as const, keys: ["C"], words: "compose write email", run: () => actions.startDraft("New") }] : []),
    { title: state.prefs.unreadOnly ? "Show read mail too" : "Show only unread mail", symbol: "mailUnread", words: "filter unread", run: () => actions.toggleUnreadOnly() },
    { title: "Check mail", symbol: "refresh", words: "sync refresh fetch", run: () => actions.checkNow() },
    { title: "Settings", symbol: "settings", keys: [mod, ","], words: "preferences density text size images", run: () => actions.openSettings() },
    { title: "Sorting rules", symbol: "sliders", words: "categories filters learned prompt", run: () => actions.openSettings("sorting") },
    { title: "Add account", symbol: "plus", words: "connect mailbox email", run: () => actions.openAddAccount() },
    ...LAYOUTS.filter((layout) => layout.id !== state.prefs.layout && !phone()).map((layout) => ({ title: `Layout: ${layout.name}`, detail: layout.summary, symbol: "sliders" as const, words: "view pane classic compact", run: () => actions.setLayout(layout.id) })),
    { title: "Sign out", symbol: "logOut", words: "log out exit", run: () => void actions.logout() },
  ]
  return [{ name: "This message", items: message }, { name: "Commands", items: app }, { name: "Go to", items: go }].filter((section) => section.items.length)
}

function sections(state: AppState, actions: Actions): Section[] {
  const query = state.paletteQuery.trim(), all = commands(state, actions)
  if (!query) return all
  const scored = all.flatMap((section) => section.items).flatMap((item, order) => {
    const scores = [fuzzyScore(query, item.title), keywordScore(query, item.words ?? "")].filter((score): score is number => score !== null)
    return scores.length ? [{ item, order, score: Math.min(...scores) }] : []
  }).sort((a, b) => a.score - b.score || a.order - b.order)
  const search: PaletteItem = { title: `Search mail for “${query}”`, symbol: "search", keys: [enterSymbol()], run: () => actions.runSearch(query) }
  // Most people type here to find mail. A command only comes first when its name starts like this.
  const best = scored.filter(({ score }) => score < 3).slice(0, 5).map(({ item }) => item), rest = scored.filter(({ score }) => score >= 3).slice(0, 4).map(({ item }) => item)
  const mail = state.foundMail.query === query ? state.foundMail.hits.map(({ row }) => ({ title: row.facts.subject || "No subject", mail: row, run: () => actions.openThread(row) })) : []
  return [{ name: "", items: best.length ? [...best, search] : [search] }, { name: "Mail", items: mail }, { name: mail.length ? "Commands" : "", items: rest }].filter((section) => section.items.length)
}

export function paletteItems(state: AppState, actions: Actions): PaletteItem[] {
  return sections(state, actions).flatMap((section) => section.items)
}

export function renderPaletteList(list: HTMLElement, state: AppState, actions: Actions): void {
  list.replaceChildren()
  let index = 0
  const count = paletteItems(state, actions).length, active = Math.max(0, Math.min(state.paletteIndex, count - 1))
  for (const section of sections(state, actions)) {
    if (section.name) list.append(el("div", { class: "palette-title", role: "presentation" }, section.name))
    for (const item of section.items) {
      const at = index++, { mail } = item, sender = mail?.participants || mail?.facts.sender || ""
      list.append(el("button", {
        class: `palette-row${at === active ? " is-active" : ""}${mail ? " is-mail" : ""}`, type: "button", role: "option", tabindex: "-1", "aria-selected": String(at === active), dataset: { index: String(at) },
        onPointermove: (ev: PointerEvent) => { if (ev.pointerType !== "touch" && (ev.movementX || ev.movementY)) actions.setPaletteIndex(at) },
        onClick: () => { actions.closePalette(); item.run() },
      },
      mail ? avatar({ path: mail.facts.sender_icon, address: mail.facts.sender_address, name: sender, size: 28 }) : icon(item.symbol ?? "chevronRight", 17),
      mail ? el("span", { class: "palette-mail" }, el("b", null, sender), el("span", null, mailPreview(item.title))) : el("span", { class: "palette-name" }, item.title, item.detail ? el("span", { class: "palette-detail" }, item.detail) : null),
      mail ? el("time", { class: "palette-detail" }, fmtRowTime(mail.facts.date, state.view?.clock ?? null)) : item.keys ? keycaps(item.keys) : null))
    }
  }
}

export function renderPalette(state: AppState, actions: Actions): HTMLElement {
  const list = el("div", { class: "palette-list", role: "listbox", id: "palette-list", "aria-label": "Results" })
  renderPaletteList(list, state, actions)
  const input = el("input", {
    class: "palette-input", id: "palette-input", type: "text", value: state.paletteQuery, placeholder: "Search mail or run a command", autocomplete: "off", spellcheck: "false", "aria-label": "Search mail or run a command", "aria-controls": "palette-list",
    onInput: (ev: Event) => actions.setPaletteQuery((ev.currentTarget as HTMLInputElement).value),
    onKeydown: (ev: KeyboardEvent) => {
      if (ev.isComposing) return
      const items = paletteItems(state, actions), step = ev.key === "ArrowDown" ? 1 : ev.key === "ArrowUp" ? -1 : 0
      if (step) actions.setPaletteIndex((state.paletteIndex + step + items.length) % items.length, true)
      else if (ev.key === "Enter") {
        const picked = items[Math.max(0, Math.min(state.paletteIndex, items.length - 1))]
        actions.closePalette()
        picked?.run()
      } else if (ev.key === "Escape") actions.closePalette()
      else return
      ev.preventDefault()
      ev.stopPropagation()
    },
  })
  queueMicrotask(() => input.focus())
  return el("div", { class: "scrim", onMousedown: (ev: MouseEvent) => { if (ev.target === ev.currentTarget) actions.closePalette() } },
    el("div", { class: "palette", role: "dialog", "aria-modal": "true", "aria-label": "Search and commands" }, el("div", { class: "palette-head" }, icon("search", 19), input), list))
}
