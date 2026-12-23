import { arrivalTime, phone, type Composers } from "../compose"
import { el, enterSymbol, memo, modSymbol } from "../dom"
import { fmtBytes } from "../format"
import { icon, type IconName } from "../icons"
import { isAddress, nameOf, readRecipients } from "../people"
import { renderPlainText } from "../sanitize"
import type { AppState, ComposeState, DraftMode, ReaderMessageHeader, RecipientField } from "../types"
import { avatar } from "./avatar"
import { compactMessageLinks } from "./mailDisplay"
import { openMenu } from "./menu"

const TITLES: Record<DraftMode, string> = { New: "New message", Reply: "Reply", ReplyAll: "Reply all", Forward: "Forward" }
const LABELS: Record<RecipientField, string> = { toText: "To", ccText: "Cc", bccText: "Bcc" }

function tool(name: string, symbol: IconName, run: (ev: MouseEvent) => void, more: { keys?: string; on?: boolean; disabled?: boolean; label?: string; menu?: boolean } = {}): HTMLElement {
  return el("button", {
    class: `icon-btn${more.on ? " is-on" : ""}${more.label ? " has-label" : ""}`, type: "button", disabled: more.disabled, "aria-label": name,
    "aria-pressed": more.on === undefined ? undefined : String(more.on), "aria-haspopup": more.menu ? "menu" : undefined,
    dataset: more.label ? {} : { tip: name, ...(more.keys ? { keys: more.keys } : {}) }, onClick: run,
  }, icon(symbol, 17), more.label ? el("span", null, more.label) : null)
}

// Recipients

function chip(c: ComposeState, field: RecipientField, address: string, index: number, compose: Composers): HTMLElement {
  const good = isAddress(address), name = nameOf(address) ?? address
  return el("span", { class: `chip${good ? "" : " is-bad"}`, dataset: { key: address } },
    el("button", {
      class: "chip-name", type: "button", "aria-haspopup": "menu", "aria-label": good ? name : `${address}, not a full address`, dataset: { tip: address },
      onClick: (ev: MouseEvent) => openMenu(ev.currentTarget as HTMLElement, address, [
        { label: "Copy address", icon: "copy", run: () => void navigator.clipboard?.writeText(address) },
        { label: "Edit address", icon: "compose", run: () => compose.removeRecipient(c, field, index, true) },
        { label: "Remove", icon: "close", run: () => compose.removeRecipient(c, field, index) },
      ]),
    }, good ? null : icon("alert", 13), el("bdi", null, name)),
    el("button", { class: "chip-x", type: "button", tabindex: "-1", "aria-label": `Remove ${name}`, onClick: () => compose.removeRecipient(c, field, index) }, icon("close", 12)))
}

function people(c: ComposeState, field: RecipientField, compose: Composers, hint = ""): HTMLElement {
  const { done, typing } = readRecipients(c[field]), label = LABELS[field]
  const found = c.suggest?.field === field ? c.suggest : null, listId = `${c.id}-${field}-people`
  return el("div", {
    class: "people", dataset: { key: field },
    // The whole line belongs to the field.
    onMousedown: (ev: MouseEvent) => {
      const line = ev.currentTarget as HTMLElement
      if (ev.target !== line && !(ev.target as Element).classList.contains("people-entry")) return
      ev.preventDefault()
      line.querySelector<HTMLInputElement>("input")?.focus()
    },
  },
  ...done.map((address, index) => chip(c, field, address, index, compose)),
  el("div", { class: "people-entry" }, el("input", {
    class: "people-input", type: "text", inputmode: "email", value: typing, "aria-label": label, placeholder: done.length ? "" : hint, autocomplete: "off", autocapitalize: "off", spellcheck: "false",
    role: "combobox", "aria-expanded": String(!!found), "aria-autocomplete": "list", "aria-controls": found ? listId : undefined,
    "aria-activedescendant": found ? `${listId}-${found.index}` : undefined,
    onInput: (ev: Event) => {
      const input = ev.currentTarget as HTMLInputElement
      compose.type(c, field, input.value)
      const { typing: rest } = readRecipients(c[field])
      if (input.value !== rest) input.value = rest
    },
    onBlur: () => compose.blurRecipients(c, field),
    onKeydown: (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.metaKey || ev.ctrlKey) return
      const now = c.suggest?.field === field ? c.suggest : null, { typing: rest, done: chips } = readRecipients(c[field])
      if (now && (ev.key === "ArrowDown" || ev.key === "ArrowUp")) compose.moveSuggestion(c, ev.key === "ArrowDown" ? 1 : -1)
      // A whole address is what someone meant, also while a similar one is on offer.
      else if (now && !isAddress(rest.trim()) && (ev.key === "Enter" || ev.key === "Tab")) compose.pick(c, field, now.people[now.index])
      else if (ev.key === "Enter" && rest.trim()) compose.finish(c, field)
      else if (ev.key === "Enter") (ev.currentTarget as HTMLElement).closest(".composer")?.querySelector<HTMLElement>(".composer-subject, .composer-text")?.focus()
      else if (ev.key === "Backspace" && !(ev.currentTarget as HTMLInputElement).value && chips.length) compose.removeRecipient(c, field, chips.length - 1)
      else if (ev.key === "Escape" && now) compose.closeSuggestions(c)
      else return
      ev.preventDefault()
      ev.stopPropagation()
    },
  })),
  found ? el("div", { class: "people-list", id: listId, role: "listbox", "aria-label": "People" }, ...found.people.map((person, index) => el("button", {
    class: `people-choice${index === found.index ? " is-active" : ""}`, type: "button", tabindex: "-1", role: "option", id: `${listId}-${index}`,
    "aria-selected": String(index === found.index), dataset: { key: person.address },
    // Keeps the field focused, so typing goes on after a choice.
    onMousedown: (ev: MouseEvent) => ev.preventDefault(),
    onClick: () => compose.pick(c, field, person),
  }, avatar({ path: person.icon, address: person.address, name: person.name || person.address, size: 28 }), el("span", { class: "people-who" }, el("b", null, person.name || person.address),
    person.name ? el("span", null, person.address) : null)))) : null)
}

// Drafting with AI

/** The light that runs around the bar while the model writes. Strokes of different lengths share one head, so the tail fades. */
function comet(): Element {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.setAttribute("class", "comet")
  svg.setAttribute("aria-hidden", "true")
  for (let step = 1; step <= 16; step++) {
    const line = document.createElementNS("http://www.w3.org/2000/svg", "rect")
    for (const [name, value] of Object.entries({ width: "100%", height: "100%", rx: "13.25", pathLength: "1000", style: `--tail: ${Math.round((step / 16) ** 1.5 * 300)}` })) line.setAttribute(name, value)
    svg.append(line)
  }
  return svg
}

function wishBar(c: ComposeState, compose: Composers): HTMLElement {
  const { writer } = c, writing = writer.phase === "writing", empty = !writer.wish.trim(), changes = !!c.body.trim()
  return el("div", { class: "wish-box" },
    el("div", { class: `wish${writing ? " is-writing" : ""}` },
      writing ? memo(comet(), "comet") : null,
      icon("sparkles", 18, "wish-spark"),
      el("div", { class: "grows wish-grows", dataset: { text: writer.wish } }, el("textarea", {
        class: "wish-text", rows: 1, value: writer.wish, disabled: writing, "aria-label": changes ? "What should change" : "What the email should say", enterkeyhint: "send",
        placeholder: changes ? "What should change?" : "What should it say?",
        onInput: (ev: Event) => compose.wish(c, (ev.currentTarget as HTMLTextAreaElement).value),
        onKeydown: (ev: KeyboardEvent) => {
          if (ev.isComposing) return
          if (ev.key === "Enter" && !ev.shiftKey && !ev.metaKey && !ev.ctrlKey) void compose.write(c)
          else if (ev.key === "Escape" || (ev.key === "Backspace" && !(ev.currentTarget as HTMLTextAreaElement).value)) compose.closeWriter(c)
          else return
          ev.preventDefault()
          ev.stopPropagation()
        },
      })),
      el("button", {
        class: `wish-go${empty ? " is-empty" : ""}`, type: "button", "aria-label": writing ? "Stop" : empty ? "Close" : "Write draft",
        onClick: () => writing ? compose.stop(c) : empty ? compose.closeWriter(c) : void compose.write(c),
      }, icon(writing ? "stop" : empty ? "close" : "arrowUp", writing ? 16 : 15))),
    writer.problem ? el("p", { class: "wish-problem", role: "alert" }, writer.problem) : null)
}

/** The finished text settles onto the page in the order it is read. Then the real text field takes over in the same place. */
function arriving(c: ComposeState): HTMLElement {
  const text = c.body, total = arrivalTime(text)
  let at = 0
  return memo(el("div", { class: "arriving", "aria-hidden": "true" }, ...text.split(/(\s+)/).filter(Boolean).map((part) => {
    const start = at
    at += part.length
    return /^\s/.test(part) ? part : el("span", { style: `animation-delay: ${Math.round(start / text.length * total)}ms` }, part)
  })), c.writer.last)
}

// The composer

function status(c: ComposeState): string {
  if (c.saving) return "Saving…"
  return c.draft && c.touched.size && !c.dirty && !c.uploads.length ? "Saved" : ""
}

function files(c: ComposeState, compose: Composers): HTMLElement | null {
  const done = c.draft?.attachments ?? []
  if (!done.length && !c.uploads.length && !c.coming.length) return null
  const card = (id: string, name: string, size: number | undefined, sent?: number) => el("span", { class: "file", dataset: { key: id } },
    icon("paperclip", 14), el("span", { class: "file-name", title: name }, name), size === undefined ? null : el("span", { class: "file-size" }, fmtBytes(size)),
    el("button", { class: "file-x", type: "button", "aria-label": `Remove ${name}`, onClick: () => compose.removeFile(c, id) }, icon("close", 13)),
    sent === undefined || !size ? null : el("span", { class: "file-bar", role: "progressbar", "aria-label": `Attaching ${name}`, "aria-valuenow": Math.round(sent / size * 100) },
      el("span", { style: `transform: scaleX(${Math.max(0.04, sent / size)})` })))
  const coming = c.coming.map((file) => el("span", { class: "file", dataset: { key: `coming-${file.id}` } }, icon("paperclip", 14), el("span", { class: "file-name", title: file.name }, file.name || "Attachment"),
    el("span", { class: "file-size" }, c.error ? "Not added" : "Adding…")))
  return el("div", { class: "files" }, ...coming, ...done.map((file) => card(file.id, file.name || "Attachment", file.size)),
    ...c.uploads.map((file) => card(file.id, file.name, file.size, file.sent)))
}

function chooseFiles(c: ComposeState, compose: Composers): void {
  const input = el("input", { type: "file", multiple: true })
  input.addEventListener("change", () => compose.attach(c, [...(input.files ?? [])]))
  input.click()
}

const holdsFiles = (ev: DragEvent) => !!ev.dataTransfer?.types.includes("Files")

/** One draft, right under the message it answers or in a window of its own. */
export function renderComposer(c: ComposeState, state: AppState, compose: Composers, header: ReaderMessageHeader | null = null): HTMLElement {
  const { writer } = c, small = c.size === "small", inWindow = c.place === "window"
  const writing = writer.phase === "writing", asking = writing || writer.phase === "asking"
  const title = c.subject.trim() || TITLES[c.mode], account = compose.owner(c), senders = compose.senders(c)
  const canSend = account ? account.rights.can_send : true, mod = modSymbol()

  const copies = c.copies ? null : el("button", { class: "field-more", type: "button", "aria-label": "Add Cc or Bcc", onClick: () => compose.showCopies(c, "ccText") }, "Cc Bcc")
  const line = (field: RecipientField, ...more: Array<HTMLElement | null>) => el("div", { class: "field", dataset: { key: field } },
    el("span", { class: "field-label" }, LABELS[field]), people(c, field, compose), ...more)
  const copyLines = c.copies ? [line("ccText"), line("bccText")] : []

  const from = senders.length > 1 ? el("div", { class: "field", dataset: { key: "from" } }, el("span", { class: "field-label" }, "From"),
    el("button", {
      class: "from", type: "button", "aria-haspopup": "menu", "aria-label": `From, ${c.from}`,
      onClick: (ev: MouseEvent) => {
        const groups = [...new Set(senders.map((sender) => sender.group))]
        openMenu(ev.currentTarget as HTMLElement, "From", groups.flatMap((group) => [...(groups.length > 1 ? [group] : []),
          ...senders.filter((sender) => sender.group === group).map(({ address }) => ({ label: address, checked: address === c.from, run: () => compose.setFrom(c, address) }))]))
      },
    }, el("bdi", null, c.from), icon("chevronDown", 14))) : null

  const subject = c.editSubject || inWindow ? el("div", { class: "field", dataset: { key: "subject" } }, el("input", {
    class: "composer-subject", type: "text", value: c.subject, placeholder: "Subject", "aria-label": "Subject", autocomplete: "off",
    onInput: (ev: Event) => compose.edit(c, "subject", (ev.currentTarget as HTMLInputElement).value),
    onKeydown: (ev: KeyboardEvent) => {
      if (ev.key !== "Enter" || ev.isComposing || ev.metaKey || ev.ctrlKey) return
      ev.preventDefault()
      ;(ev.currentTarget as HTMLElement).closest(".composer")?.querySelector<HTMLElement>(".composer-text")?.focus()
    },
  })) : null

  const several = !!header && new Set([...(header.to ?? []), ...(header.cc ?? [])].map((person) => person.address.toLowerCase())).size > 1
  const answer = inWindow ? null : el("button", {
    class: "reply-mode", type: "button", "aria-haspopup": "menu", "aria-label": `${TITLES[c.mode]}. Change how to answer`,
    onClick: (ev: MouseEvent) => openMenu(ev.currentTarget as HTMLElement, "How to answer", [
      ...(c.mode === "Forward" || !header ? [] : [
        { label: "Reply", icon: "reply" as const, checked: c.mode === "Reply", run: () => compose.changeMode(c, "Reply", header) },
        ...(several ? [{ label: "Reply all", icon: "replyAll" as const, checked: c.mode === "ReplyAll", run: () => compose.changeMode(c, "ReplyAll", header) }] : []), null]),
      ...(c.editSubject ? [] : [{ label: "Edit subject", icon: "text" as const, run: () => compose.editSubject(c) }]),
      { label: "Open in a window", icon: "popOut", run: () => compose.popOut(c) },
    ]),
  }, icon(c.mode === "Forward" ? "forward" : c.mode === "ReplyAll" ? "replyAll" : "reply", 17), icon("chevronDown", 12))

  const head = inWindow ? el("header", { class: "composer-head" },
    el("button", { class: "composer-title", type: "button", "aria-expanded": String(!small), title, onClick: () => { if (!phone()) compose.resize(c, small ? "normal" : "small") } }, title),
    tool(small ? "Open" : "Minimize", small ? "chevronUp" : "minus", () => compose.resize(c, small ? "normal" : "small")),
    tool(c.size === "large" ? "Make smaller" : "Make larger", c.size === "large" ? "collapse" : "expand", () => compose.resize(c, c.size === "large" ? "normal" : "large")),
    tool("Save and close", "close", () => compose.close(c), { keys: "Esc" })) : null

  const fields = el("div", { class: "composer-fields" },
    inWindow ? line("toText", copies) : el("div", { class: "field reply-line", dataset: { key: "toText" } }, answer, people(c, "toText", compose, "To"), copies,
      tool("Open in a window", "popOut", () => compose.popOut(c))),
    ...copyLines, from, subject)

  const page = el("div", {
    class: "composer-scroll",
    // The empty space below the text belongs to the message.
    onMousedown: (ev: MouseEvent) => {
      if (ev.target !== ev.currentTarget || writing) return
      ev.preventDefault()
      compose.focus(c, "end")
    },
  },
    asking ? wishBar(c, compose) : null,
    el("div", {
      class: "grows composer-page", dataset: { text: c.body },
      // Someone who wants to type does not wait for the last words to land.
      onPointerdown: () => compose.arrived(c),
    }, el("textarea", {
      class: `composer-text${writer.phase === "arriving" ? " is-hidden" : ""}`, rows: 1, value: c.body, disabled: writing, "aria-label": "Message body",
      placeholder: asking ? "" : phone() ? "Write your message" : "Write, or press / to draft with AI",
      onInput: (ev: Event) => compose.edit(c, "body", (ev.currentTarget as HTMLTextAreaElement).value),
      onKeydown: (ev: KeyboardEvent) => {
        compose.arrived(c)
        if (ev.key !== "/" || ev.isComposing || ev.metaKey || ev.ctrlKey || (ev.currentTarget as HTMLTextAreaElement).value) return
        ev.preventDefault()
        compose.ask(c)
      },
      onPaste: (ev: ClipboardEvent) => {
        const pasted = [...(ev.clipboardData?.files ?? [])]
        if (!pasted.length || ev.clipboardData?.getData("text/plain")) return
        ev.preventDefault()
        compose.attach(c, pasted)
      },
    }), writer.phase === "arriving" ? arriving(c) : null),
    c.draft?.quote || (c.parent && !c.draft) ? el("button", {
      class: "fold", type: "button", "aria-expanded": String(c.showQuote), "aria-label": c.showQuote ? "Hide the message below" : "Show the message below",
      dataset: { tip: c.showQuote ? "Hide the message below" : "Show the message below" }, onClick: () => compose.toggleQuote(c),
    }, icon("more", 18)) : null,
    c.showQuote && c.draft?.quote ? el("div", { class: "composer-quote" }, memo(el("div", { class: "letter is-quote" }, compactMessageLinks(renderPlainText(c.draft.quote))), c.draft.quote),
      el("button", { class: "text-btn", type: "button", onClick: () => compose.removeQuote(c) }, "Remove quote")) : null,
    files(c, compose),
    c.draft?.left_out?.length ? el("p", { class: "composer-note" }, `${c.draft.left_out.map((name) => `“${name}”`).join(", ")} ${c.draft.left_out.length === 1 ? "isn’t" : "aren’t"} included. Files can add up to 10 MB in one message.`) : null)

  const tools = el("footer", { class: "composer-tools" },
    canSend ? el("button", {
      class: "solid", type: "button", disabled: writing, "aria-keyshortcuts": "Meta+Enter Control+Enter",
      dataset: { tip: (state.dir?.accounts.length ?? 0) > 1 ? `Send from ${c.from}` : "Send", keys: `${mod} ${enterSymbol()}` }, onClick: () => compose.send(c),
    }, "Send") : null,
    tool("Draft with AI", "sparkles", () => asking ? compose.closeWriter(c) : compose.ask(c), { on: asking, label: "Draft with AI" }),
    compose.canUndoWriting(c) ? tool("Undo draft", "undo", () => compose.undoWriting(c)) : null,
    tool("Attach files", "paperclip", () => chooseFiles(c, compose)),
    tool(c.trackOpens ? "Stop tracking opens" : "Track opens", "eye", () => compose.toggleTracking(c), { on: c.trackOpens }),
    el("span", { class: "composer-status", role: "status" }, status(c)),
    tool("Discard draft", "trash", () => compose.discard(c)))

  return el("section", {
    class: `composer is-${c.place} is-${c.size}`, role: inWindow ? "dialog" : "group", "aria-label": title, dataset: { key: c.id },
    onDragover: (ev: DragEvent) => {
      if (!holdsFiles(ev)) return
      ev.preventDefault()
      ;(ev.currentTarget as HTMLElement).classList.add("is-dropping")
    },
    onDragleave: (ev: DragEvent) => {
      const node = ev.currentTarget as HTMLElement
      if (!node.contains(ev.relatedTarget as Node | null)) node.classList.remove("is-dropping")
    },
    onDrop: (ev: DragEvent) => {
      if (!holdsFiles(ev)) return
      ev.preventDefault()
      ;(ev.currentTarget as HTMLElement).classList.remove("is-dropping")
      compose.attach(c, [...(ev.dataTransfer?.files ?? [])])
    },
    onKeydown: (ev: KeyboardEvent) => {
      const mine = ev.metaKey || ev.ctrlKey, key = ev.key.toLowerCase()
      if (ev.key === "Escape") {
        if (writer.phase === "asking") compose.closeWriter(c)
        else compose.close(c)
      } else if (mine && ev.key === "Enter") {
        if (canSend) compose.send(c)
      } else if (mine && !ev.shiftKey && key === "j") {
        if (asking) compose.closeWriter(c)
        else compose.ask(c)
      } else if (mine && !ev.shiftKey && key === "s") void compose.save(c)
      else if (mine && ev.shiftKey && key === "c") compose.showCopies(c, "ccText")
      else if (mine && ev.shiftKey && key === "b") compose.showCopies(c, "bccText")
      else return
      ev.preventDefault()
      ev.stopPropagation()
    },
  }, head, small ? null : el("div", { class: "composer-main" }, fields, page,
    c.error ? el("p", { class: "composer-error", role: "alert" }, icon("alert", 15), el("span", null, c.error)) : null, tools),
  small ? null : el("div", { class: "drop-note", "aria-hidden": "true" }, "Drop files to attach them"))
}

/** Every window at the bottom of the page, the first one in the corner. */
export function renderWindows(state: AppState, compose: Composers): HTMLElement {
  const open = state.composers.filter((c) => c.place === "window")
  return el("div", { class: `windows${open.some((c) => c.size === "large") ? " has-large" : ""}`, id: "windows",
    onMousedown: (ev: MouseEvent) => {
      const large = open.find((c) => c.size === "large")
      if (large && ev.target === ev.currentTarget) compose.resize(large, "normal")
    } }, ...open.map((c) => renderComposer(c, state, compose)))
}
