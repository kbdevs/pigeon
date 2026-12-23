import type { Actions } from "../actions"
import { phone, type Composers } from "../compose"
import { el, kept, keycaps } from "../dom"
import { fmtBytes, fmtFullDate, fmtMessageDate, spacedCode } from "../format"
import { icon, type IconName } from "../icons"
import { isDesigned, splitReply, wordsOf } from "../letter"
import { accountLabel } from "../people"
import { parseEmail, renderHtmlFrame, renderPlainText, sanitizeHtml } from "../sanitize"
import { threadCursorId } from "../state"
import type { AppState, Category, DraftMode, MailAddress, MessageAttachment, ReaderMessage, ReaderMessageHeader } from "../types"
import { avatar } from "./avatar"
import { renderComposer } from "./composer"
import { categoryEntries } from "./list"
import { compactMessageLinks, mailPreview } from "./mailDisplay"
import { openMenu, type MenuEntry } from "./menu"

// What a message is made of. Reading a long newsletter takes a while, so it happens once.
interface Reading { html: string | undefined; plain: string; designed: boolean; earlier: boolean; pictures: boolean }
const readings = new Map<string, Reading>()

function read(message: ReaderMessage, html: string | undefined, folds: boolean): Reading {
  const { id } = message.header, plain = (message.text?.trim() || message.header.text?.trim() || message.header.preview || "").trim(), known = readings.get(id)
  if (known && known.html === html && known.plain === plain) return known
  let reading: Reading = { html, plain, designed: false, earlier: folds && !!splitReply(plain).earlier, pictures: false }
  if (html?.trim()) {
    const { body } = parseEmail(html)
    if (isDesigned(body)) {
      const clean = sanitizeHtml(html, true, folds)
      if (clean.fragment.textContent?.trim() || clean.fragment.querySelector("img")) {
        reading = { html, plain, designed: true, earlier: clean.hasEarlier, pictures: clean.remoteImages.size > 0 }
      }
    } else {
      const words = wordsOf(body, folds)
      // Without any words in it, the plain text says more.
      if (words.text.textContent?.trim()) reading = { html, plain, designed: false, earlier: !!words.earlier, pictures: false }
      else reading.html = undefined
    }
  }
  if (readings.size > 40) readings.clear()
  readings.set(id, reading)
  return reading
}

const letter = (words: Node, more = "") => el("div", { class: `letter ${more}`.trim() }, words)

function bodyOf(message: ReaderMessage, state: AppState, actions: Actions): Array<HTMLElement | null> {
  const r = state.reader!, { id } = message.header, subject = r.page?.title ?? ""
  const folds = !/^fwd?:/i.test(subject.trim()), reading = read(message, r.bodies.get(id), folds)
  const { html, plain, designed } = reading, other = r.otherView.has(id), showing = r.showQuoted.has(id)
  const fold = reading.earlier ? el("button", {
    class: "fold", type: "button", "aria-expanded": String(showing), "aria-label": showing ? "Hide earlier messages" : "Show earlier messages",
    dataset: { tip: showing ? "Hide earlier messages" : "Show earlier messages" },
    onClick: (ev: MouseEvent) => {
      // The email stays where it is and opens up by itself.
      const paper = (ev.currentTarget as HTMLElement).closest(".message")?.querySelector<HTMLIFrameElement>("iframe")?.contentDocument?.documentElement
      paper?.toggleAttribute("data-earlier", !showing)
      actions.toggleQuoted(id)
    },
  }, icon("more", 18)) : null

  if (html && designed !== other) {
    const images = state.prefs.images || r.imagesAllowed.has(id)
    return [
      reading.pictures && !images ? el("button", { class: "pill", type: "button", dataset: { tip: "The sender can see that you opened this message" }, onClick: () => actions.showImages(id) }, "Load images") : null,
      kept(`${id}:paper`, [html, images, folds], () => renderHtmlFrame(sanitizeHtml(html, images, folds), images, showing)),
      fold,
    ]
  }
  if (html && !designed) {
    const words = () => wordsOf(parseEmail(html).body, folds)
    return [
      kept(`${id}:words`, [html, folds], () => letter(compactMessageLinks(words().text))),
      fold,
      showing ? kept(`${id}:earlier`, [html, folds], () => letter(compactMessageLinks(words().earlier ?? document.createDocumentFragment()), "is-quote")) : null,
    ]
  }
  if (!plain) return [el("p", { class: "message-none" }, "This message has no text.")]
  const { text, earlier } = folds ? splitReply(plain) : { text: plain, earlier: "" }
  return [
    kept(`${id}:plain`, [plain, folds], () => letter(compactMessageLinks(renderPlainText(text)))),
    earlier ? fold ?? null : null,
    earlier && showing ? kept(`${id}:earlier`, [plain, folds], () => letter(compactMessageLinks(renderPlainText(earlier)), "is-quote")) : null,
  ]
}

const own = (state: AppState) => new Set((state.dir?.accounts ?? []).flatMap((a) => [a.info.address, ...a.identities.map((identity) => identity.address)]).map((address) => address.toLowerCase()))

/** Which account received it comes first. Everyone else is a name. */
function recipientLine(header: ReaderMessageHeader | null, state: AppState): string {
  const mine = own(state), people = [...(header?.to ?? []), ...(header?.cc ?? [])], isMine = (person: MailAddress) => mine.has(person.address.toLowerCase())
  if (!people.length) {
    const account = state.dir?.accounts.find((a) => a.info.id === state.reader?.key.account)
    return account ? "to " + accountLabel(account.info.address) : ""
  }
  const names = [...people.filter(isMine), ...people.filter((person) => !isMine(person))]
    .map((person) => isMine(person) ? accountLabel(person.address) : (person.name || person.address).split(" ")[0])
  return "to " + names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "")
}

function details(header: ReaderMessageHeader, state: AppState, actions: Actions): HTMLElement {
  const line = (label: string, people: MailAddress[]) => people.length ? [el("dt", null, label), el("dd", null, ...people.map((person) => el("button", {
    class: "person", type: "button", "aria-haspopup": "menu",
    onClick: (ev: MouseEvent) => openMenu(ev.currentTarget as HTMLElement, person.address, personMenu(person, actions)),
  }, el("bdi", null, person.name || person.address), person.name ? el("bdi", { class: "person-address" }, person.address) : null)))] : []
  return el("dl", { class: "message-details" }, ...line("From", header.from ? [header.from] : []), ...line("To", header.to ?? []), ...line("Cc", header.cc ?? []),
    el("dt", null, "Date"), el("dd", null, fmtFullDate(header.date, state.view?.clock ?? null)))
}

function personMenu(person: MailAddress, actions: Actions): MenuEntry[] {
  return [
    { label: "Copy address", detail: person.address, icon: "copy", run: () => actions.copyText(person.address, "Address copied") },
    { label: "New message", icon: "compose", run: () => actions.startDraft("New", { to: person.address }) },
    { label: "Find mail from this address", icon: "search", run: () => actions.runSearch(person.address) },
  ]
}

const FILE_ICONS: Array<[RegExp, IconName]> = [[/^image\//, "image"], [/zip|compressed|tar/, "archive"], [/^text\/calendar/, "bell"]]

function fileCard(file: MessageAttachment, message: string, state: AppState, actions: Actions): HTMLElement {
  const r = state.reader!, here = r.downloading.get(`${message}\x1f${file.id}`), busy = here !== undefined, name = file.name || "Attachment"
  return el("button", {
    class: "file is-button", type: "button", disabled: busy, dataset: { key: file.id }, title: file.name,
    onClick: () => actions.downloadAttachment(r.key, message, file),
  }, icon(FILE_ICONS.find(([kind]) => kind.test(file.mime))?.[1] ?? "file", 16), el("span", { class: "file-name" }, name),
  el("span", { class: "file-size" }, busy ? (here ? `${Math.round(here * 100)}%` : "Saving…") : file.downloadable ? fmtBytes(file.size) : "Too large to open here"), file.downloadable ? icon("download", 15) : null,
  busy ? el("span", { class: "file-bar", role: "progressbar", "aria-label": `Saving ${name}`, "aria-valuenow": Math.round(here * 100) }, el("span", { style: `transform: scaleX(${Math.max(0.04, here)})` })) : null)
}

/** Every way to answer, for the buttons, the menu and the keyboard. */
export function answers(header: ReaderMessageHeader | null, state: AppState): Array<{ mode: DraftMode; label: string; symbol: IconName; key: string }> {
  const people = new Set([...(header?.to ?? []), ...(header?.cc ?? [])].map((person) => person.address.toLowerCase()))
  const mine = own(state), several = [...people].filter((address) => !mine.has(address)).length > 0
  return [
    { mode: "Reply", label: "Reply", symbol: "reply", key: "R" },
    ...(several ? [{ mode: "ReplyAll" as const, label: "Reply all", symbol: "replyAll" as const, key: "A" }] : []),
    { mode: "Forward", label: "Forward", symbol: "forward", key: "F" },
  ]
}

function renderMessage(message: ReaderMessage | null, state: AppState, actions: Actions, compose: Composers): HTMLElement {
  const r = state.reader!, header = message?.header ?? null, facts = r.row?.facts, id = header?.id ?? r.key.id
  const address = header?.from?.address?.trim() || facts?.sender_address || "", name = header?.from?.name?.trim() || facts?.sender || address || "Unknown sender"
  const open = r.details.has(id), starred = header?.starred ?? !!facts?.starred, account = state.dir?.accounts.find((a) => a.info.id === r.key.account)
  const clock = state.view?.clock ?? null, date = header?.date ?? facts?.date ?? 0, code = message ? message.signin?.code : r.row?.signin?.code
  const canDraft = account?.rights.can_draft !== false, files = (header?.attachments ?? []).filter((file) => !file.inline)
  const composer = state.composers.find((c) => c.place === "reply" && c.parent?.id === r.key.id)
  const ways = answers(header, state), start = (mode: DraftMode, ai = false) => actions.startDraft(mode, { ai })

  const more = (ev: MouseEvent) => openMenu(ev.currentTarget as HTMLElement, "More", [
    ...(canDraft ? [...ways.map((way) => ({ label: way.label, icon: way.symbol, keys: [way.key], run: () => start(way.mode) })),
      { label: "Draft with AI", icon: "sparkles" as const, run: () => start("Reply", true) }, null] : []),
    ...(header && r.bodies.has(id) ? [{ label: read(message!, r.bodies.get(id), true).designed === r.otherView.has(id) ? "Show original layout" : "Show plain text", icon: "text" as const, run: () => actions.toggleView(id) }] : []),
    ...personMenu({ name, address }, actions),
  ], "end")

  return el("article", { class: "message", dataset: { key: id } },
    el("header", { class: "message-head" },
      avatar({ path: header?.sender_icon ?? facts?.sender_icon, address, name, size: 40 }),
      el("div", { class: "message-who" },
        el("div", { class: "message-from" }, el("bdi", { class: "message-name" }, name),
          address && address.toLowerCase() !== name.toLowerCase() ? el("bdi", { class: "message-address", dir: "ltr" }, address) : null),
        el("button", { class: "message-to", type: "button", "aria-expanded": String(open), "aria-label": "Show everyone on this message", disabled: !header, onClick: () => actions.toggleDetails(id) },
          el("span", null, recipientLine(header, state)), icon("chevronDown", 12))),
      el("div", { class: "message-side" },
        el("time", { class: "message-time", title: fmtFullDate(date, clock) }, fmtMessageDate(date, clock)),
        el("button", { class: `icon-btn${starred ? " is-lit" : ""}`, type: "button", "aria-label": starred ? "Remove star" : "Star", "aria-pressed": String(starred),
          dataset: { tip: starred ? "Remove star" : "Star", keys: "S" }, onClick: () => actions.toggleStar(r.key, starred) }, icon(starred ? "starFilled" : "star", 17)),
        canDraft ? el("button", { class: "icon-btn", type: "button", "aria-label": "Reply", dataset: { tip: "Reply", keys: "R" }, onClick: () => start("Reply") }, icon("reply", 17)) : null,
        el("button", { class: "icon-btn", type: "button", "aria-label": "More", "aria-haspopup": "menu", dataset: { tip: "More" }, onClick: more }, icon("more", 18)))),
    open && header ? details(header, state, actions) : null,
    code ? el("button", { class: "code", type: "button", onClick: () => actions.copyCode(code) },
      el("span", { class: "code-digits" }, spacedCode(code)), icon(r.copiedCode === code ? "check" : "copy", 15), el("span", null, r.copiedCode === code ? "Copied" : "Copy code")) : null,
    files.length ? el("div", { class: "files" }, ...files.map((file) => fileCard(file, id, state, actions))) : null,
    message ? el("div", { class: "message-body" }, ...bodyOf(message, state, actions),
      header?.clipped ? el("p", { class: "message-note" }, "This message is longer than Pigeon can show. Open it with your mail provider to read the rest.") : null)
      : r.error ? el("div", { class: "message-body" }, el("p", { class: "message-none" }, r.error), el("button", { class: "pill", type: "button", onClick: () => actions.openAgain() }, "Try again"))
        : el("p", { class: "message-wait" }, "Loading…"),
    composer ? renderComposer(composer, state, compose, header)
      : message && canDraft ? el("div", { class: "answers", role: "group", "aria-label": "Answer" },
        ...ways.map((way) => el("button", { class: "pill", type: "button", "aria-keyshortcuts": way.key, onClick: () => start(way.mode) }, icon(way.symbol, 16), way.label, phone() ? null : keycaps([way.key]))),
        el("button", { class: "pill", type: "button", onClick: () => start("Reply", true) }, icon("sparkles", 16), "Draft with AI", phone() ? null : keycaps(["D"]))) : null)
}

/** What can happen to the open message, and the way to the next one. */
export function readerTools(state: AppState, actions: Actions): HTMLElement[] {
  const r = state.reader!, { key } = r, header = r.page?.messages.at(-1)?.header, at = r.order.findIndex((other) => threadCursorId(other) === threadCursorId(key))
  const unread = header?.unread ?? false, total = state.searchQuery !== null ? state.searchTotal : state.view?.rows_total ?? r.order.length
  const tool = (name: string, symbol: IconName, keys: string, run: (ev: MouseEvent) => void, more: Record<string, unknown> = {}) => el("button", {
    class: "icon-btn", type: "button", "aria-label": name, dataset: { tip: name, keys }, onClick: run, ...more }, icon(symbol, 18))
  return [
    tool("Archive", "archive", "E", () => actions.archive([key])),
    tool("Move to Trash", "trash", "#", () => actions.trash([key])),
    tool(unread ? "Mark as read" : "Mark as unread", unread ? "mailOpen" : "mailUnread", "U", () => actions.setRead([key], unread)),
    tool("Change category", "tag", "V", (ev) => openMenu(ev.currentTarget as HTMLElement, "Change category", categoryEntries(categoryOf(state), (to) => actions.file([key], to))), { "aria-haspopup": "menu" }),
    el("span", { class: "bar-gap" }),
    ...(at >= 0 && r.order.length > 1 ? [
      el("span", { class: "bar-place" }, `${(at + 1).toLocaleString("en-US")} of ${Math.max(total, r.order.length).toLocaleString("en-US")}`),
      tool("Newer", "chevronUp", "K", () => actions.openNeighbor(-1), { disabled: at === 0 }),
      tool("Older", "chevronDown", "J", () => actions.openNeighbor(1), { disabled: at === r.order.length - 1 }),
    ] : []),
  ]
}

export function categoryOf(state: AppState): Category | null {
  return (state.reader?.row?.facts.category as Category | null | undefined) ?? null
}

export function renderReader(state: AppState, actions: Actions, compose: Composers): HTMLElement {
  const r = state.reader!, subject = r.page?.title || r.row?.facts.subject || (r.page ? "No subject" : "")
  const messages = r.page?.messages ?? [null]
  return el("main", {
    class: "tray reader", dataset: { key: threadCursorId(r.key) },
    onKeydown: (ev: KeyboardEvent) => {
      // In a split view the list also handles Enter.
      if (ev.key === "Enter" && (ev.target instanceof HTMLButtonElement || ev.target instanceof HTMLAnchorElement)) ev.stopPropagation()
    },
  }, el("div", { class: "reader-scroll" }, el("div", { class: "reader-col" },
    el("h1", { class: "reader-subject", dir: "auto" }, mailPreview(subject)),
    ...messages.map((message) => renderMessage(message, state, actions, compose)))))
}
