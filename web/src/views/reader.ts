import type { Actions } from "../actions"
import { el, keycaps } from "../dom"
import { fmtAddress, fmtBytes, fmtMessageDate } from "../format"
import { icon } from "../icons"
import { extractOtpCode, renderHtmlFrame, renderPlainText, sanitizeHtml } from "../sanitize"
import type { AppState, MailAddress, ReaderMessage } from "../types"
import { compactMessageLinks, mailPreview, senderIcon } from "./mailDisplay"

function recipients(label: string, addresses: MailAddress[]): HTMLElement | null {
  const line = addresses?.map((address) => fmtAddress(address)).filter(Boolean).join(", ")
  return line ? el("div", { class: "msg-rcpt-line" }, el("span", null, label), el("bdi", null, line)) : null
}

function renderMessage(
  msg: ReaderMessage,
  isOnly: boolean,
  isLast: boolean,
  subject: string,
  state: AppState,
  actions: Actions,
): HTMLElement {
  const r = state.reader!
  const h = msg.header
  const isOpen = isOnly || r.expanded.has(h.id)
  const clock = state.view?.clock ?? null
  const fromAddr = h.from?.address?.trim() || ""
  const fromName = h.from?.name?.trim() || (msg.from_me ? "Me" : fromAddr || msg.from_raw || "Unknown sender")
  const avatar = senderIcon(h.sender_icon)
  const toggle = () => actions.toggleMessage(h.id)
  const dateStr = fmtMessageDate(h.date, clock)

  if (!isOpen) {
    return el(
      "button",
      {
        class: "msg-collapsed",
        type: "button",
        "aria-expanded": "false",
        onClick: toggle,
      },
      avatar,
      el("span", { class: "msg-collapsed-from", dir: "auto" }, msg.from_me ? "Me" : fromName),
      el("span", { class: "msg-collapsed-preview", dir: "auto" }, mailPreview(h.preview || "")),
      el("span", { class: "msg-collapsed-date" }, dateStr),
    )
  }

  const head = el(
    "header",
    {
      class: "msg-open-head",
      onClick: isOnly ? undefined : (event: MouseEvent) => {
        // Keep addresses selectable, and let the explicit toggle handle its own click.
        if ((event.target as Element).closest("button") || window.getSelection()?.isCollapsed === false) return
        toggle()
      },
    },
    avatar,
    el(
      "div",
      { class: "msg-head-left" },
      el(
        "div",
        { class: "msg-from-line" },
        el("bdi", { class: "msg-from-name" }, fromName),
        fromAddr && fromAddr.toLowerCase() !== fromName.toLowerCase()
          ? el("bdi", { class: "msg-from-addr", dir: "ltr" }, fromAddr)
          : null,
      ),
      recipients("To", h.to),
      recipients("Cc", h.cc),
    ),
    el(
      "div",
      { class: "msg-head-right" },
      h.starred ? icon("starFilled", 13) : null,
      el("span", null, dateStr),
    ),
    isOnly ? null : el("button", {
      class: "icon-btn msg-collapse",
      type: "button",
      title: "Collapse message",
      "aria-label": `Collapse message from ${fromName}`,
      "aria-expanded": "true",
      onClick: toggle,
    }, icon("chevronDown")),
  )

  const richHtml = r.bodies.get(h.id)
  const loadingBody = r.loadingBodies.has(h.id)
  const loadImages = r.imagesAllowed.has(h.id)
  let canLoadImages = false
  let blockedImages = 0
  let trackersRemoved = 0
  const bodyEl = el("div", { class: "msg-body" })

  if (richHtml !== undefined && richHtml.trim().length > 0) {
    const clean = sanitizeHtml(richHtml, loadImages)
    canLoadImages = clean.remoteImages.size > 0 && !loadImages
    blockedImages = clean.blockedImages
    trackersRemoved = clean.trackersRemoved
    if (clean.fragment.textContent?.trim() || clean.fragment.querySelector("img")) {
      compactMessageLinks(clean.fragment)
      bodyEl.appendChild(renderHtmlFrame(clean, loadImages))
    }
  }

  if (!bodyEl.hasChildNodes()) {
    if (h.text?.trim()) {
      bodyEl.appendChild(compactMessageLinks(renderPlainText(h.text)))
    } else if (loadingBody) {
      bodyEl.appendChild(el("p", { style: "color: var(--faint)" }, "Loading message…"))
    } else if (h.preview) {
      bodyEl.appendChild(compactMessageLinks(renderPlainText(h.preview)))
    } else {
      bodyEl.appendChild(el("p", { style: "color: var(--faint)" }, "(Empty message)"))
    }
  }

  // Privacy / remote image / tracker notice
  let privacyEl: HTMLElement | null = null
  if (blockedImages > 0 || trackersRemoved > 0) {
    const bits: string[] = []
    if (blockedImages === 1) bits.push("1 remote picture blocked")
    else if (blockedImages > 1) bits.push(`${blockedImages} remote pictures blocked`)
    if (trackersRemoved === 1) bits.push("1 tracker removed")
    else if (trackersRemoved > 1) bits.push(`${trackersRemoved} trackers removed`)

    privacyEl = el(
      "div",
      { class: "privacy-bar" },
      el("span", { class: "privacy-bar-text" }, icon("shield", 14), el("span", null, bits.join(" · "))),
      canLoadImages && richHtml ? el("button", {
        class: "key-btn", type: "button", title: "The sender may see that you opened this message.",
        onClick: () => {
          r.imagesAllowed.add(h.id)
          const clean = sanitizeHtml(richHtml, true)
          compactMessageLinks(clean.fragment)
          bodyEl.replaceChildren(renderHtmlFrame(clean, true))
          privacyEl?.remove()
        },
      }, "Load images") : null,
    )
  }

  // OTP sign-in code strip (on latest message)
  let otpEl: HTMLElement | null = null
  if (isLast) {
    const code = extractOtpCode(subject, h.text || h.preview || "", msg.from_me, msg.impostor)
    if (code) {
      const copied = r.copiedCode === code
      const display = /^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code
      otpEl = el(
        "div",
        { class: "otp-bar" },
        el(
          "button",
          {
            class: "otp-btn",
            type: "button",
            onClick: () => actions.copyOtp(code),
          },
          icon(copied ? "check" : "copy", 14),
          el("span", null, copied ? "Copied" : "Copy code"),
          el("span", { class: "otp-code" }, display),
        ),
      )
    }
  }

  // Quoted text
  let quoteEl: HTMLElement | null = null
  if (h.quoted && h.quoted.trim().length > 0 && richHtml === undefined) {
    const showing = r.showQuoted.has(h.id)
    quoteEl = el(
      "div",
      null,
      el(
        "button",
        {
          class: "quote-toggle",
          type: "button",
          "aria-label": showing ? "Hide quoted text" : "Show quoted text",
          "aria-expanded": showing ? "true" : "false",
          onClick: () => actions.toggleQuoted(h.id),
        },
        showing ? "Hide quoted text" : "Show quoted text",
      ),
      showing ? el("div", { class: "msg-quoted" }, compactMessageLinks(renderPlainText(h.quoted))) : null,
    )
  }

  // Attachments
  const visibleAtts = (h.attachments || []).filter((a) => !a.inline)
  let attsEl: HTMLElement | null = null
  if (visibleAtts.length > 0) {
    attsEl = el(
      "div",
      { class: "msg-attachments" },
      ...visibleAtts.map((att) => {
        const dlKey = `${h.id}\x1f${att.id}`
        const busy = r.downloading.has(dlKey)
        return el(
          "button",
          {
            class: "att-chip",
            type: "button",
            disabled: !att.downloadable || busy,
            title: att.name,
            onClick: () => actions.downloadAttachment(r.key, h.id, att),
          },
          icon("paperclip", 13),
          el("span", { class: "att-name" }, att.name || "Attachment"),
          el("span", { class: "att-size" }, busy ? "Saving…" : fmtBytes(att.size)),
          icon("download", 13),
        )
      }),
    )
  }

  return el("article", { class: "msg-open" }, head, privacyEl, otpEl, bodyEl, quoteEl, attsEl)
}

export function renderReader(state: AppState, actions: Actions): HTMLElement {
  const r = state.reader!
  const tray = el("main", {
    class: "tray reader",
    onKeydown: (ev: KeyboardEvent) => {
      // In a split view the list also handles Enter.
      if (ev.key === "Enter" && (ev.target instanceof HTMLButtonElement || ev.target instanceof HTMLAnchorElement)) {
        ev.stopPropagation()
      }
    },
  })

  if (r.loading && !r.page) {
    tray.appendChild(el("div", { class: "empty-state" }, el("p", { class: "empty-sub" }, "Loading conversation…")))
    return tray
  }

  if (r.error && !r.page) {
    tray.appendChild(
      el(
        "div",
        { class: "empty-state" },
        el("p", { class: "empty-title" }, "Couldn't open conversation"),
        el("p", { class: "empty-sub" }, r.error),
        el("button", { class: "key-btn", type: "button", onClick: () => actions.backFromReader() }, "Back"),
      ),
    )
    return tray
  }

  const page = r.page!
  const acct = state.dir?.accounts.find((a) => a.info.id === page.key.account)
  const subject = page.title || "(No subject)"
  const messages = page.messages
  const lastMsg = messages[messages.length - 1]
  const isOnly = messages.length === 1
  const address = acct?.info.address || lastMsg?.header.arrived_at || acct?.info.name
  const metaParts = [
    address,
    page.total > 1 ? `${page.total} messages` : "",
    acct && !acct.rights.can_send ? "Local drafts" : "",
  ].filter(Boolean)

  const col = el(
    "div",
    { class: "reader-col" },
    el("h1", { class: "reader-subject", dir: "auto", title: subject }, mailPreview(subject)),
    metaParts.length > 0 ? el("p", { class: "reader-meta" }, address ? icon("inbox", 14) : null,
      el("span", null, metaParts.join(" · "))) : null,
    page.earlier
      ? el(
          "div",
          { class: "reader-earlier" },
          el(
            "button",
            {
              class: "key-btn is-sm",
              type: "button",
              disabled: r.loadingEarlier,
              onClick: () => actions.loadEarlierMessages(),
            },
            r.loadingEarlier ? "Loading…" : "Show earlier messages",
          ),
        )
      : null,
    ...messages.map((m, i) => renderMessage(m, isOnly, i === messages.length - 1, subject, state, actions)),
  )
  tray.appendChild(el("div", { class: "reader-scroll" }, col))
  if (lastMsg && acct?.rights.can_draft !== false) {
    const buttons = [
      ["Reply", "Reply", "R"],
      ["ReplyAll", "Reply all", "A"],
      ["Forward", "Forward", "F"],
    ] as const
    tray.appendChild(el(
      "div",
      { class: "reader-actions", role: "group", "aria-label": "Message actions" },
      ...buttons.map(([mode, label, shortcut]) => el(
        "button",
        {
          class: mode === "Reply" ? "key-btn is-primary" : "key-btn",
          type: "button",
          "aria-keyshortcuts": shortcut,
          onClick: () => actions.startDraft(mode, page.key.account, lastMsg.header.id),
        },
        label,
        keycaps([shortcut]),
      )),
    ))
  }
  return tray
}
