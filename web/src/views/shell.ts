import type { Actions } from "../actions"
import type { Composers } from "../compose"
import { el, keycaps, modSymbol } from "../dom"
import { icon } from "../icons"
import { isInboxScope, placeTitle, threadCursorId } from "../state"
import type { AppState, UiKind, ViewTab } from "../types"
import { mailboxes } from "./folders"
import { CATEGORY_ICONS, draggedMail, dragsMail, renderList, searchBar, selectionBar, unreadSwitch } from "./list"
import { readerTools, renderReader } from "./reader"

export const LAYOUTS: Array<{ id: UiKind; name: string; summary: string }> = [
  { id: "mail", name: "Standard", summary: "Mailboxes on the left, one list" },
  { id: "classic", name: "Reading pane", summary: "The list and the open message side by side" },
  { id: "zen", name: "Full width", summary: "Only the list. Mailboxes open from a menu" },
]

/** Room for a list and a message next to each other */
export const splits = (state: AppState): boolean => state.prefs.layout === "classic" && window.innerWidth >= 1000

/** Five fixed labels. None of them resizes, so choosing one cannot move the others. */
function filters(state: AppState, actions: Actions): HTMLElement | null {
  const tabs = state.view?.tabs ?? []
  if (!isInboxScope(state) || !tabs.length) return null
  const active = state.tab ?? state.view?.active_tab ?? tabs[0].id
  const step = (from: number, key: string) => key === "ArrowRight" ? (from + 1) % tabs.length : key === "ArrowLeft" ? (from + tabs.length - 1) % tabs.length
    : key === "Home" ? 0 : key === "End" ? tabs.length - 1 : -1
  const button = (tab: ViewTab, index: number) => el("button", {
    class: `filter${tab.id === active ? " is-active" : ""}`, type: "button", role: "tab", title: tab.name, "aria-label": tab.unread ? `${tab.name}, ${tab.unread} unread` : tab.name,
    "aria-selected": String(tab.id === active), tabindex: tab.id === active ? "0" : "-1", dataset: { key: tab.id }, onClick: () => actions.selectTab(tab.id),
    onKeydown: (ev: KeyboardEvent) => {
      const next = step(index, ev.key)
      if (next < 0) return
      ev.preventDefault()
      ev.stopPropagation()
      actions.selectTab(tabs[next].id)
    },
    onDragover: (ev: DragEvent) => {
      if (tab.id === "all" || !dragsMail(ev)) return
      ev.preventDefault()
      ;(ev.currentTarget as HTMLElement).classList.add("is-target")
    },
    onDragleave: (ev: DragEvent) => (ev.currentTarget as HTMLElement).classList.remove("is-target"),
    onDrop: (ev: DragEvent) => {
      ev.preventDefault()
      ;(ev.currentTarget as HTMLElement).classList.remove("is-target")
      const keys = draggedMail(ev), to = tab.name as "Primary" | "Transactions" | "Updates" | "Promotions"
      if (keys.length) actions.file(keys, to)
    },
  }, icon(CATEGORY_ICONS[tab.id] ?? "inbox", 17), el("span", { class: "filter-name" }, ...(tab.name === "All Mail" ? ["All", el("span", { class: "filter-rest" }, " Mail")] : [tab.name])), el("span", { class: "filter-count" }, tab.unread > 0 ? tab.unread.toLocaleString("en-US") : ""))
  return el("div", { class: "filters", role: "tablist", "aria-label": "Inbox filters", "data-inbox-tabs": "" }, ...tabs.map(button))
}

function listPane(state: AppState, actions: Actions, activeKey: string | null, tag: "main" | "section"): HTMLElement {
  const strip = state.selected.size ? selectionBar(state, actions) : state.searchQuery !== null ? searchBar(state, actions)
    : el("div", { class: "strip" }, filters(state, actions) ?? el("h1", { class: "strip-title" }, placeTitle(state)), unreadSwitch(state, actions))
  return el(tag, { class: "list-pane", "aria-label": tag === "section" ? "Messages" : undefined }, strip, renderList(state, actions, { activeKey, tag: "div" }))
}

function readPane(state: AppState, actions: Actions, compose: Composers, beside: boolean): HTMLElement {
  if (!state.reader) return el("div", { class: "read-pane is-empty" }, el("img", { class: "nest-bird", src: "/pigeon.webp", alt: "", width: 132, height: 132 }), el("p", { class: "nest-detail" }, "Select a message to read it"))
  return el("div", { class: "read-pane" },
    el("div", { class: "strip is-tools", role: "toolbar", "aria-label": "Message" },
      el("button", { class: "icon-btn", type: "button", "aria-label": beside ? "Close message" : `Back to ${state.reader.backLabel}`, dataset: { tip: beside ? "Close message" : `Back to ${state.reader.backLabel}`, keys: "Esc" }, onClick: () => actions.backFromReader() },
        icon(beside ? "close" : "arrowLeft", 18)),
      ...readerTools(state, actions)),
    renderReader(state, actions, compose))
}

export function renderShell(state: AppState, actions: Actions, compose: Composers): HTMLElement {
  const { layout } = state.prefs, split = splits(state), reading = state.screen === "reader" && state.reader !== null
  const canWrite = state.dir?.accounts.some((a) => a.rights.can_draft) === true, write = () => void actions.startDraft("New")
  const bar = el("header", { class: "bar" },
    el("button", { class: "icon-btn bar-menu", type: "button", "aria-label": "Mailboxes", "aria-haspopup": "menu", "aria-expanded": String(state.foldersOpen), onClick: () => actions.toggleFolders() }, icon("menu", 18)),
    el("button", { class: "brand", type: "button", "aria-label": "Pigeon, go to Inbox", onClick: () => actions.openScope("@inboxes") }, el("img", { src: "/icon-192.png", alt: "", width: 26, height: 26 }), el("span", null, "Pigeon")),
    el("button", { class: "search-btn", type: "button", "aria-label": "Search mail or run a command", onClick: () => actions.openPalette() }, icon("search", 17), el("span", null, "Search mail"), keycaps([modSymbol(), "K"])),
    el("span", { class: "bar-gap" }),
    state.offline ? el("span", { class: "bar-note", role: "status" }, "Offline") : null,
    canWrite ? el("button", { class: "solid bar-compose", type: "button", "aria-label": "Compose", onClick: write }, icon("compose", 17), el("span", null, "Compose")) : null,
    el("button", { class: `icon-btn${state.settingsOpen ? " is-on" : ""}`, type: "button", "aria-label": "Settings", dataset: { tip: "Settings", keys: `${modSymbol()} ,` }, onClick: () => actions.openSettings() }, icon("settings", 19)))

  const side = el("aside", { class: "side" },
    canWrite ? el("button", { class: "solid side-compose", type: "button", dataset: { tip: "New message", keys: "C" }, onClick: write }, icon("compose", 17), "Compose") : null, mailboxes(state, actions))
  const active = state.reader ? threadCursorId(state.reader.key) : null
  const surface = split ? el("div", { class: "surface is-split" }, listPane(state, actions, reading ? active : null, "section"), readPane(state, actions, compose, true))
    : el("div", { class: "surface" }, reading ? readPane(state, actions, compose, false) : listPane(state, actions, null, "main"))
  return el("div", { class: `shell is-${layout}${reading ? " is-reading" : ""}` }, bar, el("div", { class: "panes" }, side, surface))
}
