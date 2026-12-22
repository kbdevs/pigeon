import type { Actions } from "../actions"
import { el, enterSymbol, keycaps, modSymbol, shiftSymbol } from "../dom"
import { isAccountGoogle, isAccountPigeon } from "../format"
import { icon } from "../icons"
import type { AppState } from "../types"

export function canPickFrom(state: AppState, accountId: string, currentFrom: string): boolean {
  const acct = state.dir?.accounts.find((a) => a.info.id === accountId)
  if (!acct) return false
  const verified = acct.identities.filter((i) => i.verified)
  const hasAliases = !isAccountGoogle(acct.info.kind) && !isAccountPigeon(acct.info.kind)
  if (verified.length > 1 || (!isAccountPigeon(acct.info.kind) && acct.sender_aliases.length > 0) || hasAliases) return true
  return verified.length > 0 && verified[0].address.toLowerCase() !== currentFrom.toLowerCase()
}

export function renderCompose(state: AppState, actions: Actions): HTMLElement {
  const c = state.compose!
  const acct = state.dir?.accounts.find((a) => a.info.id === c.draft.account)
  const canSend = acct ? acct.rights.can_send : true
  const pickable = canPickFrom(state, c.draft.account, c.from)

  const toInput = el("input", {
    class: "compose-input",
    type: "text",
    value: c.toText,
    "aria-label": "To",
    autocomplete: "off",
    spellcheck: "false",
    disabled: c.sending,
    onInput: (ev: Event) => actions.updateComposeField("toText", (ev.currentTarget as HTMLInputElement).value),
  })

  const ccInput = el("input", {
    class: "compose-input",
    type: "text",
    value: c.ccText,
    "aria-label": "Cc",
    autocomplete: "off",
    spellcheck: "false",
    disabled: c.sending,
    onInput: (ev: Event) => actions.updateComposeField("ccText", (ev.currentTarget as HTMLInputElement).value),
  })

  const bccInput = el("input", {
    class: "compose-input",
    type: "text",
    value: c.bccText,
    "aria-label": "Bcc",
    autocomplete: "off",
    spellcheck: "false",
    disabled: c.sending,
    onInput: (ev: Event) => actions.updateComposeField("bccText", (ev.currentTarget as HTMLInputElement).value),
  })

  const fromBtn = el(
    "button",
    {
      class: `compose-from-btn${pickable ? " is-pickable" : ""}`,
      type: "button",
      disabled: c.sending || !pickable,
      title: pickable ? `Change From (${shiftSymbol()}${modSymbol()}F)` : undefined,
      onClick: () => {
        if (pickable) actions.openPalette({ kind: "fromDraft", account: c.draft.account })
      },
    },
    el("span", { class: "compose-from-text" }, c.from || acct?.info.address || ""),
    pickable ? icon("chevronDown", 13) : null,
  )

  const subjectInput = el("input", {
    class: "compose-subject",
    type: "text",
    value: c.subject,
    placeholder: "Subject",
    "aria-label": "Subject",
    disabled: c.sending,
    onInput: (ev: Event) => actions.updateComposeField("subject", (ev.currentTarget as HTMLInputElement).value),
  })

  const bodyArea = el("textarea", {
    class: "compose-textarea",
    placeholder: "Write your message",
    "aria-label": "Message body",
    value: c.body,
    disabled: c.sending,
    onInput: (ev: Event) => actions.updateComposeField("body", (ev.currentTarget as HTMLInputElement).value),
  })

  const fields = el(
    "div",
    { class: "compose-fields" },
    el(
      "div",
      { class: "compose-row" },
      el("span", { class: "compose-label" }, "To"),
      toInput,
    ),
    el(
      "div",
      { class: "compose-row" },
      el("span", { class: "compose-label" }, "Cc"),
      ccInput,
      !c.bccOpen
        ? el(
            "button",
            {
              class: "compose-bcc-btn",
              type: "button",
              onClick: () => actions.toggleComposeBcc(),
            },
            "Bcc",
          )
        : null,
    ),
    c.bccOpen
      ? el(
          "div",
          { class: "compose-row" },
          el("span", { class: "compose-label" }, "Bcc"),
          bccInput,
        )
      : null,
    el(
      "div",
      { class: "compose-row" },
      el("span", { class: "compose-label" }, "From"),
      fromBtn,
    ),
  )

  const statusText = c.sending
    ? "Sending…"
    : c.saving
      ? "Saving…"
      : c.dirty
        ? "Unsaved"
        : c.status || "Saved"

  const footerLeft = el("div", { class: "compose-footer-left" })
  if (canSend) {
    footerLeft.appendChild(
      el(
        "button",
        {
          class: "key-btn is-primary",
          type: "button",
          disabled: c.sending,
          onClick: () => void actions.sendCompose(),
        },
        c.sending ? "Sending…" : "Send",
      ),
    )
    footerLeft.appendChild(keycaps([modSymbol(), enterSymbol()]))
    footerLeft.appendChild(
      el(
        "button",
        {
          class: "key-btn",
          type: "button",
          disabled: c.sending,
          onClick: () => void actions.saveCompose(false),
        },
        "Save draft",
      ),
    )
  } else {
    footerLeft.appendChild(
      el(
        "button",
        {
          class: "key-btn is-primary",
          type: "button",
          disabled: c.sending,
          onClick: () => void actions.saveCompose(false),
        },
        "Save draft",
      ),
    )
    footerLeft.appendChild(keycaps([modSymbol(), "S"]))
  }

  footerLeft.appendChild(
    el(
      "button",
      {
        class: "key-btn",
        type: "button",
        disabled: c.sending,
        onClick: () => void actions.discardCompose(),
      },
      "Discard",
    ),
  )

  const notice = el(
    "p",
    { class: "compose-tracking-note", id: "tracking-note", hidden: !c.trackOpens },
    "Pigeon records the first image load. Mail apps can block the pixel or load it through a proxy.",
  )
  if (canSend) {
    const tracking = el("input", {
      type: "checkbox",
      checked: c.trackOpens,
      disabled: c.sending,
      "aria-describedby": notice.id,
      onChange: (ev: Event) => actions.updateComposeField("trackOpens", (ev.currentTarget as HTMLInputElement).checked),
    })
    footerLeft.appendChild(el("label", { class: "compose-tracking" }, tracking, "Track opens"))
  }

  const wrap = el(
    "div",
    { class: "compose-wrap", dataset: { key: c.draft.id } },
    fields,
    subjectInput,
    el(
      "div",
      { class: "compose-body-scroll" },
      bodyArea,
      c.draft.quote ? el("div", { class: "compose-quote" }, c.draft.quote) : null,
    ),
    el("p", { class: "compose-error", id: "compose-error", role: "alert", hidden: !c.error }, c.error),
    canSend ? notice : null,
    el(
      "div",
      { class: "compose-footer" },
      footerLeft,
      el("span", { class: "compose-status", id: "compose-status" }, statusText),
    ),
  )

  return el("main", { class: "tray" }, wrap)
}
