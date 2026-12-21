import type { Actions } from "../actions"
import { fetchTracking, stopTracking } from "../api"
import { el } from "../dom"
import { fmtMessageDate } from "../format"
import { icon } from "../icons"
import type { AppState, TrackedMessage } from "../types"

export function renderTracking(state: AppState, actions: Actions): HTMLElement {
  const clock = state.view?.clock ?? null
  const list = el("div", { "aria-live": "polite" })
  const empty = el("p", { class: "tracking-note" }, "No tracked mail. Select “Track opens” before you send a message.")
  const notice = el("div", { hidden: true },
    el("p", { class: "tracking-note" }, "Pigeon records the first image load. Mail apps can block the image or load it through a proxy, even if no one reads the message."),
    el("p", { class: "settings-row-sub" }, "When you stop tracking, Pigeon deletes the record and keeps the message."),
  )
  const refresh = el("button", { class: "key-btn is-sm", type: "button", onClick: load }, icon("refresh", 14), "Refresh")
  const back = el("button", { class: "key-btn is-sm", type: "button", onClick: () => actions.openSettings() }, icon("chevronLeft", 14), "Settings")

  function row(item: TrackedMessage): HTMLElement {
    const account = state.dir?.accounts.find((a) => a.info.id === item.account)
    const subject = item.subject || "(No subject)"
    const error = el("div", { class: "account-form-error", role: "alert" })
    const stop = el("button", {
      class: "key-btn is-sm",
      type: "button",
      "aria-label": `Stop tracking “${subject}” and delete its tracking record`,
      onClick: async () => {
        stop.disabled = true
        refresh.disabled = true
        stop.textContent = "Stopping…"
        error.textContent = ""
        try {
          await stopTracking(item.id)
          entry.remove()
          if (!list.childElementCount) {
            notice.hidden = true
            list.appendChild(empty)
          }
        } catch {
          error.textContent = "Couldn’t stop tracking. Try again."
          stop.textContent = "Stop tracking"
          stop.disabled = false
        } finally {
          refresh.disabled = !!list.querySelector("button:disabled")
        }
      },
    }, "Stop tracking")
    const entry = el(
      "div",
      { class: "account-card" },
      el(
        "div",
        { class: "account-info" },
        el("div", { class: "account-name", title: subject }, subject),
        el("div", { class: "account-addr" }, account?.info.address || account?.info.name || "Unknown account"),
        el("div", { class: "settings-row-sub" }, `Sent ${fmtMessageDate(item.sent, clock)}`),
        el("div", { class: "settings-row-sub" }, item.opened === null
          ? "No image load recorded"
          : `First image load ${fmtMessageDate(item.opened, clock)}`),
        error,
      ),
      stop,
    )
    return entry
  }

  async function load(): Promise<void> {
    refresh.disabled = true
    notice.hidden = true
    list.replaceChildren(el("p", { class: "settings-row-sub" }, "Loading…"))
    try {
      const items = await fetchTracking()
      notice.hidden = items.length === 0
      list.replaceChildren(...items.sort((a, b) => b.sent - a.sent).map(row))
      if (!items.length) list.appendChild(empty)
    } catch {
      list.replaceChildren(el("p", { role: "alert" }, "Couldn’t load tracked mail. Select Refresh to try again."))
    } finally {
      refresh.disabled = false
    }
  }

  void load()
  queueMicrotask(() => back.focus())
  return el(
    "div",
    { class: "settings-body", id: "tracked-mail" },
    el("div", { class: "settings-footer" }, back, refresh),
    notice,
    list,
  )
}
