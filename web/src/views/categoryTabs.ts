import type { Actions } from "../actions"
import { el } from "../dom"
import type { AppState } from "../types"

export function renderCategoryTabs(
  state: AppState,
  actions: Actions,
  className: string,
  buttonClass: string,
): HTMLElement | null {
  if (state.searchQuery !== null) return null
  const tabs = state.view?.tabs ?? []
  const isInbox = state.scope === "@inboxes" || state.dir?.boxes.some((box) => box.id === state.scope && box.role === "inbox")
  if (!isInbox || tabs.length === 0) return null
  const active = state.tab ?? state.view?.active_tab ?? tabs[0].id
  const nav = el("nav", { class: className, role: "tablist", "aria-label": "Inbox categories", "data-inbox-tabs": "" })
  tabs.forEach((tab, index) => {
    const selected = tab.id === active
    nav.appendChild(el("button", {
      class: `${buttonClass}${selected ? " is-active" : ""}`,
      type: "button",
      role: "tab",
      "aria-selected": selected ? "true" : "false",
      tabIndex: selected ? 0 : -1,
      onClick: () => actions.selectTab(tab.id),
      onKeydown: (event: KeyboardEvent) => {
        const next = event.key === "ArrowRight" ? (index + 1) % tabs.length
          : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
            : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1
        if (next < 0) return
        event.preventDefault()
        event.stopPropagation()
        actions.selectTab(tabs[next].id)
      },
    }, tab.name, el("span", { class: "category-tab-count", "aria-label": `${tab.unread} unread` }, String(tab.unread))))
  })
  return nav
}
