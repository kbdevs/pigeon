import type { Actions } from "../actions"
import { el, keycaps, modSymbol } from "../dom"
import { fmtCount, fmtRowTime, spacedCode } from "../format"
import { icon } from "../icons"
import type { AppState, ConvKey, DraftRowData, ThreadRow } from "../types"
import { mailPreview, senderIcon } from "./mailDisplay"

export function threadCursorId(key: ConvKey): string {
  return `${key.account}\x1f${key.id}`
}

export function draftCursorId(id: string): string {
  return `draft:${id}`
}

let lastPointerX = -1
let lastPointerY = -1

function onRowPointerMove(ev: PointerEvent, id: string, actions: Actions): void {
  if (ev.pointerType === "touch" || (ev.clientX === lastPointerX && ev.clientY === lastPointerY)) return
  lastPointerX = ev.clientX
  lastPointerY = ev.clientY
  actions.setCursor(id)
}

export interface RenderListOptions {
  showDock?: boolean
  activeKey?: string | null
  tag?: "main" | "section" | "div"
}

function buildRow(
  item: ThreadRow | DraftRowData,
  state: AppState,
  actions: Actions,
  activeKey: string | null,
  showAccount: boolean,
): HTMLElement {
  const isThread = "facts" in item
  const facts = isThread ? item.facts : null
  const id = isThread ? threadCursorId(item.key) : draftCursorId(item.id)
  const data = isThread ? item.facts : item
  const accountId = isThread ? item.key.account : item.account
  const account = state.dir?.accounts.find((a) => a.info.id === accountId)
  const address = account?.info.address || facts?.arrived_at || account?.info.name
  const sender = isThread
    ? item.participants || item.facts.sender || item.facts.sender_address
    : item.to.join(", ") || "Draft"
  const senderLabel = sender || "(No sender)"
  const subject = data.subject || "(No subject)"
  // Codes stop working within minutes, so the list only offers one while it is new.
  const code = isThread && Date.now() - item.facts.date < 3_600_000 ? item.signin?.code : undefined
  const isCursor = state.cursorKey === id
  const isReading = activeKey === id
  const tools: HTMLElement[] = []
  if (isThread && account && !item.facts.draft && state.screen !== "compose" && !isDraftsScope(state)) {
    if (account.rights.star !== "Refused") {
      const label = item.facts.starred ? "Unstar" : "Star"
      tools.push(el("button", {
        type: "button", class: "icon-btn", title: `${label} (S)`, "aria-label": label,
        onClick: () => actions.toggleStar(item.key, item.facts.starred),
      }, icon(item.facts.starred ? "starFilled" : "star")))
    }
    if (account.rights.archive !== "Refused") {
      tools.push(el("button", {
        type: "button", class: "icon-btn", title: "Mark done (E)", "aria-label": "Mark done",
        onClick: () => actions.archiveKey(item.key, isReading),
      }, icon("check")))
    }
  }

  return el(
    "div",
    {
      class: `mail-row${facts?.unread ? " is-unread" : ""}${isCursor ? " is-cursor" : ""}${isReading ? " is-reading" : ""}`,
      role: "row",
      "aria-selected": String(isCursor),
      "aria-current": isReading ? "true" : undefined,
      dataset: { key: id },
      onPointermove: (ev: PointerEvent) => onRowPointerMove(ev, id, actions),
      onFocusin: () => actions.setCursor(id),
      onClick: () => isThread ? actions.openThread(item) : actions.openDraftRow(item),
    },
    senderIcon(facts?.sender_icon),
    el(
      "div",
      { class: "row-sender", role: "gridcell" },
      facts?.unread ? el("span", { class: "unread-dot" }, el("span", { class: "sr-only" }, "Unread")) : null,
      el("button", {
        class: "row-sender-name", type: "button", dir: "auto", title: facts?.sender_address || senderLabel,
        "aria-label": `Open ${subject} · ${senderLabel}`,
      }, senderLabel),
      facts && facts.messages > 1 ? el("span", { class: "row-count" }, String(facts.messages)) : null,
    ),
    el(
      "div",
      { class: "row-main", role: "gridcell" },
      el("span", { class: "row-subject", title: subject, dir: "auto" }, mailPreview(subject)),
      data.preview && !code ? el("span", { class: "row-preview", dir: "auto" }, mailPreview(data.preview)) : null,
      isThread && code ? el("button", {
        class: "otp-btn row-code", type: "button", title: "Copy code", "aria-label": `Copy code ${code}`,
        onClick: (ev: MouseEvent) => {
          ev.stopPropagation()
          // Whoever took the code is done with the message.
          if (item.facts.unread) actions.toggleRead(item.key, true)
          actions.copyOtp(code)
        },
      }, icon("copy", 13), el("span", { class: "otp-code" }, spacedCode(code))) : null,
    ),
    showAccount && address
      ? el("div", { class: "row-account", title: address, role: "gridcell" },
          icon("inbox", 13), el("bdi", { dir: "ltr" }, address))
      : null,
    el(
      "div",
      { class: "row-end", role: "gridcell" },
      facts?.attachment ? el("span", { role: "img", "aria-label": "Attachment" }, icon("paperclip", 13)) : null,
      facts?.starred ? el("span", { role: "img", "aria-label": "Starred" }, icon("starFilled", 13)) : null,
      el("span", { class: "row-time" }, fmtRowTime(data.date, state.view?.clock ?? null)),
      tools.length ? el("div", {
        class: "row-tools",
        onClick: (ev: MouseEvent) => ev.stopPropagation(),
      }, ...tools) : null,
    ),
  )
}

export function isDraftsScope(state: AppState): boolean {
  if (state.scope === "@drafts") return true
  const box = state.dir?.boxes.find((b) => b.id === state.scope)
  return box?.role === "drafts"
}

export function renderList(
  state: AppState,
  actions: Actions,
  opts: RenderListOptions = {},
): HTMLElement {
  const { showDock = true, activeKey = null, tag = "main" } = opts
  const tray = el(tag, { class: "tray" })

  // Search header bar
  if (state.searchQuery !== null) {
    const input = el("input", {
      class: "search-bar-input",
      type: "search",
      value: state.searchQuery,
      placeholder: "Search mail",
      "aria-label": "Search mail",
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
    })
    const countText = state.loadingList
      ? "Searching…"
      : `${fmtCount(state.searchTotal)} ${state.searchTotal === 1 ? "result" : "results"}`

    tray.appendChild(
      el(
        "div",
        { class: "search-bar" },
        icon("search", 15),
        input,
        el("span", { class: "search-bar-count" }, countText),
        el(
          "button",
          {
            class: "icon-btn",
            type: "button",
            title: "Clear search",
            "aria-label": "Clear search",
            onClick: () => actions.exitSearch(),
          },
          icon("close", 15),
        ),
      ),
    )
  }

  // Error state
  if (state.listError && !state.loadingList) {
    tray.appendChild(
      el(
        "div",
        { class: "empty-state" },
        el("p", { class: "empty-title" }, "Couldn't load mail"),
        el("p", { class: "empty-sub" }, state.listError),
        el(
          "button",
          {
            class: "key-btn",
            type: "button",
            onClick: () => actions.openScope(state.scope, state.tab),
          },
          "Try again",
        ),
      ),
    )
    return tray
  }

  // Initial loading
  const isEmptyForMode =
    state.searchQuery !== null
      ? state.searchHits.length === 0
      : isDraftsScope(state)
        ? state.draftRows.length === 0 && state.rows.length === 0
        : state.rows.length === 0
  if (state.loadingList && isEmptyForMode) {
    tray.appendChild(
      el(
        "div",
        { class: "empty-state" },
        el("p", { class: "empty-sub" }, state.searchQuery !== null ? "Searching…" : "Loading…"),
      ),
    )
    return tray
  }

  const scroll = el("div", {
    class: "list-scroll",
    // Another mailbox, filter or search starts at the top. The same one stays where it is.
    dataset: { key: [state.scope, state.tab, state.searchQuery].join("\x1f") },
    role: "grid",
    "aria-label": "Conversations",
    onKeydown: (ev: KeyboardEvent) => {
      // Let Enter activate a focused row button before the global cursor handler.
      if (!(ev.target instanceof HTMLButtonElement)) return
      if (ev.key === "Enter") ev.stopPropagation()
      if (["j", "k", "ArrowUp", "ArrowDown"].includes(ev.key)) ev.target.blur()
    },
    onClick: (ev: MouseEvent) => {
      if (ev.target === ev.currentTarget) actions.setCursor(null)
    },
  })

  const showAccount = (state.dir?.accounts.length ?? 0) > 1 &&
    (state.searchQuery !== null || !state.dir?.boxes.some((b) => b.id === state.scope))
  const appendRow = (item: ThreadRow | DraftRowData) =>
    scroll.appendChild(buildRow(item, state, actions, activeKey, showAccount))

  if (state.searchQuery !== null) {
    if (state.searchHits.length === 0) {
      tray.appendChild(
        el(
          "div",
          { class: "empty-state" },
          el("p", { class: "empty-title" }, "No matching mail"),
          el("p", { class: "empty-sub" }, `Nothing matched “${state.searchQuery}”.`),
        ),
      )
      return tray
    }
    for (const hit of state.searchHits) {
      appendRow(hit.row)
    }
    if (state.searchNext) {
      scroll.appendChild(
        el(
          "div",
          { class: "list-footer" },
          el(
            "button",
            {
              class: "key-btn",
              type: "button",
              disabled: state.loadingMore,
              onClick: () => actions.loadMore(),
            },
            state.loadingMore ? "Loading…" : "Load more",
          ),
        ),
      )
    }
  } else if (isDraftsScope(state)) {
    const scopeAccount = state.dir?.boxes.find((b) => b.id === state.scope)?.account ?? ""
    const localDrafts = state.draftRows.filter((d) => !scopeAccount || d.account === scopeAccount)
    const indexedThreads = state.rows.filter((r): r is { Thread: ThreadRow } => "Thread" in r)
    if (localDrafts.length === 0 && indexedThreads.length === 0) {
      tray.appendChild(
        el(
          "div",
          { class: "empty-state" },
          el("p", { class: "empty-title" }, "No drafts"),
          el("p", { class: "empty-sub" }, "Messages you start and save appear here."),
        ),
      )
    } else {
      if (localDrafts.length > 0) {
        scroll.appendChild(el("div", { class: "day-heading" }, "Saved drafts"))
        for (const d of localDrafts) appendRow(d)
      }
      if (indexedThreads.length > 0) {
        if (localDrafts.length > 0) scroll.appendChild(el("div", { class: "day-heading" }, "Synced drafts"))
        for (const r of indexedThreads) appendRow(r.Thread)
      }
      tray.appendChild(scroll)
    }
  } else {
    if (state.rows.length === 0) {
      const noAccounts = (state.dir?.accounts.length ?? 0) === 0
      const inbox = state.scope === "@inboxes"
        ? state.dir?.inbox
        : state.dir?.boxes.find((box) => box.id === state.scope && box.role === "inbox")?.count
      const tabs = state.view?.tabs ?? []
      const active = tabs.find(tab => tab.id === (state.tab ?? state.view?.active_tab))
      const showAllMail = !noAccounts && (inbox?.total ?? 0) > 0 && active && active.id !== "all" &&
        tabs.some(tab => tab.id === "all")
      tray.appendChild(
        el(
          "div",
          { class: "empty-state" },
          el("p", { class: "empty-title" }, noAccounts ? "No accounts connected" : showAllMail ? `No mail in ${active.name}` : "All clear"),
          el(
            "p",
            { class: "empty-sub" },
            noAccounts
              ? "Connect an email account to start reading and sending mail."
              : showAllMail ? "All Mail includes earlier messages that haven’t been sorted yet." : "Nothing here right now.",
          ),
          noAccounts
            ? el("button", { class: "key-btn is-primary", type: "button", onClick: () => actions.openAddAccount() }, "Add account")
            : null,
          showAllMail
            ? el("button", { class: "key-btn", type: "button", onClick: () => actions.selectTab("all") }, "Show All Mail")
            : null,
        ),
      )
    } else {
      for (const row of state.rows) {
        if ("Heading" in row) {
          scroll.appendChild(el("div", { class: "day-heading" }, row.Heading.label))
        } else if ("Thread" in row) {
          appendRow(row.Thread)
        }
      }
      if (state.nextCursor) {
        scroll.appendChild(
          el(
            "div",
            { class: "list-footer" },
            el(
              "button",
              {
                class: "key-btn",
                type: "button",
                disabled: state.loadingMore,
                onClick: () => actions.loadMore(),
              },
              state.loadingMore ? "Loading…" : "Load more",
            ),
          ),
        )
      }
      tray.appendChild(scroll)
    }
  }

  if (state.searchQuery !== null) {
    tray.appendChild(scroll)
  }

  // Floating ⌘K command bar (hidden during search; CSS hides during overlay)
  const hasAccounts = (state.dir?.accounts.length ?? 0) > 0
  if (showDock && state.searchQuery === null && hasAccounts) {
    const dock = el(
      "div",
      { class: "dock" },
      el(
        "button",
        {
          class: "dock-btn",
          type: "button",
          "aria-label": "Search or run a command",
          onClick: () => actions.openPalette({ kind: "commands" }),
        },
        icon("search", 15),
        el("span", { class: "dock-label" }, "Search or run a command"),
        keycaps([modSymbol(), "K"]),
      ),
    )
    tray.appendChild(dock)
  }

  return tray
}
