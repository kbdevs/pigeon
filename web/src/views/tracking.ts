import { fetchTracking, stopTracking } from "../api"
import { el } from "../dom"
import { fmtMessageDate } from "../format"
import { icon } from "../icons"
import { accountLabel } from "../people"
import type { AppState, TrackedMessage } from "../types"

/** Which tracked messages were opened. Loads by itself and stays as it is while mail comes in. */
export function renderTracking(state: AppState): HTMLElement {
  const clock = state.view?.clock ?? null, list = el("div", { class: "set-rows", "aria-live": "polite" }), note = el("p", { class: "set-note" })
  const say = (text: string) => list.replaceChildren(el("p", { class: "list-wait" }, text))

  function row(item: TrackedMessage): HTMLElement {
    const account = state.dir?.accounts.find((a) => a.info.id === item.account), subject = item.subject || "No subject"
    const problem = el("span", { class: "set-trouble", role: "alert" })
    const stop = el("button", { class: "pill", type: "button", "aria-label": `Stop tracking “${subject}”`, onClick: async () => {
      stop.disabled = true
      try {
        await stopTracking(item.id)
        entry.remove()
        if (!list.childElementCount) empty()
      } catch {
        problem.textContent = "Couldn’t stop tracking. Try again."
        stop.disabled = false
      }
    } }, "Stop tracking")
    const entry = el("div", { class: "set-row" }, el("span", { class: `set-eye${item.opened === null ? "" : " is-lit"}` }, icon("eye", 18)),
      el("div", { class: "set-label" }, el("bdi", null, subject), el("span", null, [item.opened === null ? "Not opened yet" : `Opened ${fmtMessageDate(item.opened, clock)}`, `sent ${fmtMessageDate(item.sent, clock)}`, ...(account ? [`from ${accountLabel(account.info.address)}`] : [])].join(" · ")), problem), stop)
    return entry
  }

  function empty(): void {
    say("No tracked mail yet. Select the eye while you write a message to see when it’s opened.")
    note.textContent = ""
  }

  say("Loading…")
  void fetchTracking().then((items) => {
    if (!items.length) return empty()
    list.replaceChildren(...items.sort((a, b) => b.sent - a.sent).map(row))
    note.textContent = "Pigeon records the first time the image in your message loads. Mail apps can block it or load it on their own, even if nobody reads the message."
  }).catch(() => say("Couldn’t load tracked mail. Close Settings and try again."))
  return el("section", { class: "set-block" }, list, note)
}
