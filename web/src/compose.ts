import { AuthError, CommandFault, cmd } from "./api"
import { formatFault } from "./format"
import { groupOf, isAddress, knownPeople, nameOf, parseRecipients, peopleIn, readRecipients, recipientText, remember } from "./people"
import type {
  AppState, ComposeState, ConvKey, DraftData, DraftMode, MailAddress, Person, ReaderMessageHeader, RecipientField, SearchPageData, ThreadRow, ToastState,
} from "./types"

export interface ComposeHost {
  state: AppState
  /** A composer came, went or moved. */
  render: () => void
  /** Something inside one composer changed. */
  paint: (c: ComposeState) => void
  focus: (c: ComposeState, what?: string) => void
  toast: (text: string, tone?: ToastState["tone"]) => void
  withUndo: (text: string, commit: (leaving: boolean) => void, undo: () => void) => void
  draftsChanged: () => Promise<void>
}

export type Composers = ReturnType<typeof createComposers>

/** What someone can type into, apart from the recipients */
type TextField = "subject" | "body"

const AUTOSAVE_MS = 1200
/** Everything attached to one message together. Bigger files travel better as a link. */
export const MAX_FILES = 10 * 1024 * 1024
const PART = 720 * 1024
const RECIPIENTS: RecipientField[] = ["toText", "ccText", "bccText"]

export const phone = (): boolean => window.innerWidth <= 680

/** Quick enough to keep up with, however long the text is. */
export function arrivalTime(text: string): number {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : Math.min(500 + text.length * 3, 2600)
}

function words(err: unknown, fallback: string): string {
  if (err instanceof CommandFault) return formatFault(err.fault)
  return err instanceof TypeError ? "Couldn’t reach Pigeon. Check your connection." : fallback
}

export function createComposers(host: ComposeHost) {
  const { state, render, paint, toast } = host
  let serial = 0

  const alive = (c: ComposeState) => state.composers.includes(c)
  const owner = (c: ComposeState) => state.dir?.accounts.find((a) => a.info.id === c.account)
  const HEAD = ["from", "toText", "ccText", "bccText", "subject"] as const
  const head = (c: ComposeState) => HEAD.slice(1).map((field) => c[field]).join("\x1f")
  const originals = new WeakMap<ComposeState, string>()

  /** Nobody wrote anything, and everything else reads as it did when this was opened. Closing it leaves nothing behind. */
  const untouched = (c: ComposeState) => c.fresh && !c.body.trim() && !c.uploads.length && head(c) === originals.get(c) && !(c.touched.has("files") && c.draft?.attachments.length)

  // Opening

  function make(mode: DraftMode, account: string, place: ComposeState["place"]): ComposeState {
    const c: ComposeState = {
      id: `composer-${++serial}`, draft: null, account, mode, parent: null, place, size: "normal", from: "", toText: "", ccText: "", bccText: "",
      subject: "", body: "", trackOpens: false, copies: false, coming: [], editSubject: mode === "New" || mode === "Forward", showQuote: false, fresh: true,
      touched: new Set(), dirty: false, work: Promise.resolve(), saving: null, timer: 0, uploads: [], error: "",
      writer: { phase: "resting", wish: "", problem: "", last: null }, suggest: null,
    }
    c.from = owner(c)?.info.address ?? ""
    return c
  }

  function show(c: ComposeState): void {
    if (c.place === "window") {
      // Two windows fit side by side. The one behind steps down to its title.
      const open = state.composers.filter((other) => other.place === "window" && other.size === "normal")
      if (window.innerWidth < 1240 * open.length) for (const other of open) other.size = "small"
      for (const other of state.composers) if (other.size === "large") other.size = "small"
    }
    state.composers.push(c)
  }

  /** The recipients and subject the server is about to choose, so nobody waits for them. */
  function guess(c: ComposeState, header: ReaderMessageHeader | null, row: ThreadRow | null): void {
    const mine = new Set((owner(c)?.identities ?? []).map((identity) => identity.address.toLowerCase()).concat(c.from.toLowerCase()))
    const from = header?.from ?? { name: row?.facts.sender ?? "", address: row?.facts.sender_address ?? "" }
    const seen = new Set(mine)
    const others = (people: MailAddress[]) => people.map((person) => person.address).filter((address) => {
      const key = address.toLowerCase()
      return isAddress(address) && !seen.has(key) && !!seen.add(key)
    })
    const subject = header || row ? (state.reader?.page?.title ?? row?.facts.subject ?? "") : "", prefix = c.mode === "Forward" ? "Fwd: " : "Re: "
    c.subject = subject.toLowerCase().startsWith(prefix.toLowerCase()) ? subject : prefix + subject
    if (c.mode === "Forward") {
      c.toText = c.ccText = ""
    } else {
      let to = others(header?.replyTo?.length ? header.replyTo : [from])
      if (!to.length && mine.has(from.address.toLowerCase())) to = others(header?.to ?? [])
      const cc = c.mode === "ReplyAll" ? others([...(header?.to ?? []), ...(header?.cc ?? [])]) : []
      c.toText = recipientText(to)
      c.ccText = recipientText(cc)
      c.copies = cc.length > 0
    }
    originals.set(c, head(c))
  }

  /** Opens at once. The server catches up behind it. */
  function start(mode: DraftMode, options: { account: string; parent?: ConvKey; header?: ReaderMessageHeader | null; row?: ThreadRow | null; ai?: boolean; to?: string; cc?: string; subject?: string; body?: string }): ComposeState {
    const { account, parent, header = null, row = null, ai = false, to = "", cc = "", subject = "", body = "" } = options
    const place = mode === "New" || phone() ? "window" : "reply"
    const twin = parent && state.composers.find((other) => other.parent?.id === parent.id && (mode === "Forward") === (other.mode === "Forward"))
    if (twin) {
      if (twin.size === "small") twin.size = "normal"
      if (twin.mode !== mode && mode !== "Forward") changeMode(twin, mode, header)
      if (ai) ask(twin)
      render()
      host.focus(twin)
      return twin
    }
    // One answer under a message at a time. Anything written there goes to Drafts.
    if (place === "reply") for (const other of state.composers.filter((other) => other.place === "reply")) close(other)
    const c = make(mode, account, place)
    if (parent) {
      c.parent = parent
      guess(c, header, row)
      // The server gets large files from the mail provider first, which takes a few seconds.
      if (mode === "Forward") c.coming = (header?.attachments ?? []).filter((file) => !file.inline).map(({ id, name, size }) => ({ id, name, size }))
    } else Object.assign(c, { toText: recipientText(parseRecipients(to)), ccText: recipientText(parseRecipients(cc)), copies: !!cc.trim(), subject, body })
    originals.set(c, head(c))
    if (ai) c.writer.phase = "asking"
    show(c)
    render()
    host.focus(c)
    // A new message only reaches the server once there is something in it.
    if (parent) void ready(c).catch((err: unknown) => {
      if (err instanceof AuthError || !alive(c)) return
      c.error = words(err, "Couldn’t load the message you’re answering. Close this and try again.")
      paint(c)
    })
    return c
  }

  function open(draft: DraftData, place: ComposeState["place"], focus = true): ComposeState {
    const already = state.composers.find((c) => c.draft?.id === draft.id)
    if (already) {
      if (already.size === "small") already.size = "normal"
      render()
      host.focus(already)
      return already
    }
    const c = make(draft.mode, draft.account, phone() ? "window" : place)
    c.fresh = false
    c.parent = draft.thread ? { account: draft.account, id: draft.thread } : null
    adopt(c, draft)
    c.body = draft.fields.body || ""
    c.trackOpens = draft.fields.track_opens === true
    show(c)
    render()
    if (focus) host.focus(c)
    return c
  }

  function adopt(c: ComposeState, draft: DraftData): void {
    const { fields } = draft
    c.draft = draft
    c.coming = []
    if (!c.touched.has("from")) c.from = draft.from || c.from
    if (!c.touched.has("toText")) c.toText = recipientText(fields.to ?? [])
    if (!c.touched.has("ccText")) c.ccText = recipientText(fields.cc ?? [])
    if (!c.touched.has("bccText")) c.bccText = recipientText(fields.bcc ?? [])
    if (!c.touched.has("subject")) c.subject = fields.subject || ""
    c.copies ||= !!(fields.cc?.length || fields.bcc?.length)
    if (!HEAD.some((field) => c.touched.has(field))) originals.set(c, head(c))
  }

  /** A draft that is open here and was changed on another device shows the change, unless there is one here too. */
  async function follow(): Promise<void> {
    await Promise.all(state.composers.map(async (c) => {
      const row = state.draftRows.find((other) => other.id === c.draft?.id)
      if (!row || row.revision <= c.draft!.revision || c.dirty || c.saving || c.uploads.length || c.writer.phase === "writing") return
      try {
        const { Draft } = await cmd<{ Draft: DraftData }>({ GetDraft: row.id })
        if (!alive(c) || c.dirty || c.saving || Draft.revision <= c.draft!.revision) return
        c.touched.clear()
        adopt(c, Draft)
        c.body = Draft.fields.body || ""
        c.trackOpens = Draft.fields.track_opens === true
        c.fresh = false
        paint(c)
      } catch { /* The next change asks again. */ }
    }))
  }

  const starting = new WeakMap<ComposeState, Promise<DraftData>>()

  /** The draft on the server, made now if there is none yet. */
  function ready(c: ComposeState): Promise<DraftData> {
    if (c.draft) return Promise.resolve(c.draft)
    let task = starting.get(c)
    if (!task) {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
      task = cmd<{ Draft: DraftData }>({ BeginDraft: { from: null, account: c.account, mode: c.mode, parent: c.parent?.id ?? null, zone } }).then(({ Draft }) => {
        adopt(c, Draft)
        if (alive(c)) paint(c)
        return Draft
      })
      starting.set(c, task)
      task.catch(() => starting.delete(c))
    }
    return task
  }

  // Saving. One request at a time for each draft, because every one of them needs the revision from the last.

  function next<T>(c: ComposeState, step: () => Promise<T>): Promise<T> {
    const task = c.work.then(step, step)
    c.work = task.catch(() => {})
    return task
  }

  function changed(c: ComposeState, what: string): void {
    c.touched.add(what)
    c.dirty = true
    c.error = ""
    window.clearTimeout(c.timer)
    c.timer = window.setTimeout(() => void save(c), AUTOSAVE_MS)
  }

  async function store(c: ComposeState): Promise<void> {
    const draft = await ready(c)
    c.dirty = false
    try {
      const { Draft } = await cmd<{ Draft: DraftData }>({ SaveDraft: {
        id: draft.id, revision: c.draft!.revision, from: c.from && c.from !== c.draft!.from ? c.from : null,
        fields: { to: parseRecipients(c.toText), cc: parseRecipients(c.ccText), bcc: parseRecipients(c.bccText), subject: c.subject, body: c.body, track_opens: c.trackOpens },
      } })
      c.draft = Draft
      c.account = Draft.account
    } catch (err) {
      c.dirty = true
      // Another device was faster, or the draft is gone there. What was written here becomes a draft of its own.
      if (!(err instanceof CommandFault) || !/changed/i.test(formatFault(err.fault)) || copied.has(c)) throw err
      copied.add(c)
      for (const field of HEAD) c.touched.add(field)
      c.draft = null
      starting.delete(c)
      toast("This draft also changed on another device. Your version is saved as a copy.", "warn")
    }
  }

  const copied = new WeakSet<ComposeState>()

  function save(c: ComposeState): Promise<boolean> {
    window.clearTimeout(c.timer)
    if (!c.dirty) return c.saving ?? Promise.resolve(true)
    return (c.saving ??= next(c, async () => {
      if (alive(c)) paint(c)
      try {
        // Whatever is typed while one request is on its way goes with the next.
        while (c.dirty) await store(c)
        return true
      } catch (err) {
        if (!(err instanceof AuthError)) c.error = words(err, "Couldn’t save this draft. Pigeon tries again with your next change.")
        return false
      } finally {
        c.saving = null
        if (alive(c)) paint(c)
      }
    }))
  }

  // Editing

  function edit(c: ComposeState, field: TextField, value: string): void {
    if (c[field] === value) return
    c[field] = value
    changed(c, field)
    paint(c)
  }

  function setFrom(c: ComposeState, address: string): void {
    if (c.from === address) return
    c.from = address
    const account = state.dir?.accounts.find((a) => a.identities.some((identity) => identity.address === address))
    if (account && !c.draft) c.account = account.info.id
    changed(c, "from")
    paint(c)
  }

  /** Every address someone can send from, in the groups of the sidebar. A reply stays with the account it arrived at. */
  function senders(c: ComposeState): Array<{ address: string; group: string }> {
    const accounts = (state.dir?.accounts ?? []).filter((a) => c.mode === "New" && !c.parent ? a.rights.can_send : a.info.id === c.account)
    return accounts.flatMap((a) => a.identities.filter((identity) => identity.verified && identity.address)
      .map((identity) => ({ address: identity.address, group: groupOf(a) })))
  }

  function toggleTracking(c: ComposeState): void {
    c.trackOpens = !c.trackOpens
    changed(c, "trackOpens")
    paint(c)
    if (c.trackOpens) toast("The first open will show in Tracked")
  }

  function changeMode(c: ComposeState, mode: DraftMode, header: ReaderMessageHeader | null): void {
    if (c.mode === mode) return
    const { subject } = c
    c.mode = mode
    guess(c, header, null)
    c.subject = subject
    c.copies = mode === "ReplyAll" && !!c.ccText
    c.touched.add("ccText")
    changed(c, "toText")
    originals.set(c, head(c))
    paint(c)
  }

  function showCopies(c: ComposeState, field: "ccText" | "bccText"): void {
    c.copies = true
    paint(c)
    host.focus(c, field)
  }

  function editSubject(c: ComposeState): void {
    c.editSubject = true
    paint(c)
    host.focus(c, "subject")
  }

  function toggleQuote(c: ComposeState): void {
    c.showQuote = !c.showQuote
    paint(c)
  }

  function removeQuote(c: ComposeState): void {
    if (!c.draft) return
    c.draft.quote = ""
    c.showQuote = false
    c.touched.add("quote")
    paint(c)
    void next(c, async () => {
      const { Draft } = await cmd<{ Draft: DraftData }>({ SaveDraft: { id: c.draft!.id, revision: c.draft!.revision, from: null, fields: c.draft!.fields, quote: false } })
      c.draft = Draft
    }).catch((err: unknown) => {
      c.error = words(err, "Couldn’t remove the quote. Try again.")
      if (alive(c)) paint(c)
    })
  }

  // Recipients. Finished addresses are chips, the rest is still being typed.

  let looking = 0

  function setRecipients(c: ComposeState, field: RecipientField, done: string[], typing = ""): void {
    const seen = new Set<string>(), value = recipientText(done.filter((address) => !seen.has(address.toLowerCase()) && !!seen.add(address.toLowerCase())), typing)
    if (c[field] === value) return
    c[field] = value
    changed(c, field)
  }

  function type(c: ComposeState, field: RecipientField, typed: string): void {
    const { done } = readRecipients(c[field]), entered = readRecipients(typed)
    // A space ends an address, but a name can contain one.
    const ends = typed.endsWith(" ") && isAddress(entered.typing.trim())
    setRecipients(c, field, [...done, ...entered.done, ...(ends ? [entered.typing.trim()] : [])], ends ? "" : entered.typing)
    suggest(c, field)
    paint(c)
  }

  function finish(c: ComposeState, field: RecipientField, address?: string): void {
    const { done, typing } = readRecipients(c[field]), added = address ?? typing.trim()
    c.suggest = null
    if (added) setRecipients(c, field, [...done, added])
    paint(c)
  }

  function pick(c: ComposeState, field: RecipientField, person: MailAddress): void {
    remember(person)
    finish(c, field, person.address)
    host.focus(c, field)
  }

  function removeRecipient(c: ComposeState, field: RecipientField, index: number, retype = false): void {
    const { done, typing } = readRecipients(c[field]), [gone] = done.splice(index, 1)
    setRecipients(c, field, done, retype ? gone : typing)
    paint(c)
    host.focus(c, field)
  }

  function blurRecipients(c: ComposeState, field: RecipientField): void {
    if (isAddress(readRecipients(c[field]).typing.trim())) return finish(c, field)
    if (!c.suggest) return
    c.suggest = null
    paint(c)
  }

  function closeSuggestions(c: ComposeState): void {
    c.suggest = null
    paint(c)
  }

  function moveSuggestion(c: ComposeState, step: number): void {
    if (!c.suggest) return
    const { people, index } = c.suggest
    c.suggest.index = (index + step + people.length) % people.length
    paint(c)
  }

  function suggest(c: ComposeState, field: RecipientField): void {
    const run = ++looking, query = readRecipients(c[field]).typing.trim()
    const offer = (people: Person[]) => {
      const chosen = new Set(RECIPIENTS.flatMap((name) => readRecipients(c[name]).done).map((address) => address.toLowerCase()))
      const open = people.filter((person) => !chosen.has(person.address.toLowerCase())).slice(0, 6)
      const kept = c.suggest?.people[c.suggest.index]?.address, index = Math.max(0, open.findIndex((person) => person.address === kept))
      c.suggest = open.length ? { field, people: open, index } : null
    }
    if (query.length < 2) {
      c.suggest = null
      return
    }
    const rows = [...state.rows.flatMap((row) => ("Thread" in row ? [row.Thread] : [])), ...state.searchHits.map((hit) => hit.row)]
    const near = merge(knownPeople(query), peopleIn(rows, query))
    offer(near)
    // The server searches everything it has synced.
    window.setTimeout(async () => {
      if (run !== looking) return
      try {
        const { SearchPage } = await cmd<{ SearchPage: SearchPageData }>({ SearchMail: { text: query.toLowerCase(), scope: "@live", limit: 60, after: null } })
        if (run !== looking || !alive(c)) return
        offer(merge(near, peopleIn(SearchPage.hits.map((hit) => hit.row), query)))
        paint(c)
      } catch { /* The people already found stay. */ }
    }, 140)
  }

  function merge(first: Person[], second: Person[]): Person[] {
    const same = (a: Person, b: Person) => a.address.toLowerCase() === b.address.toLowerCase()
    return [...first.map((person) => ({ ...person, icon: person.icon ?? second.find((other) => same(person, other))?.icon })),
      ...second.filter((person) => !first.some((other) => same(person, other)))]
  }

  // Files

  const size = (c: ComposeState) => [...(c.draft?.attachments ?? []), ...c.uploads].reduce((sum, file) => sum + (file.size ?? 0), 0)

  function attach(c: ComposeState, files: File[]): void {
    for (const file of files) {
      if (!file.size) {
        c.error = `“${file.name}” is empty, or it’s a folder. Compress a folder first.`
        continue
      }
      if (size(c) + file.size > MAX_FILES) {
        c.error = `“${file.name}” doesn’t fit. Files can add up to 10 MB in one message.`
        continue
      }
      const upload = { id: crypto.randomUUID(), name: file.name || "Attachment", size: file.size, sent: 0 }
      c.uploads.push(upload)
      c.touched.add("files")
      c.error = ""
      void next(c, async () => {
        const draft = await ready(c), parts = Math.ceil(file.size / PART)
        for (let index = 0; index < parts; index++) {
          if (!c.uploads.includes(upload)) return
          const data = await base64(file.slice(index * PART, (index + 1) * PART))
          await cmd({ UploadPart: { draft: draft.id, file: upload.id, index, data } })
          upload.sent = Math.min(file.size, (index + 1) * PART)
          paint(c)
        }
        if (!c.uploads.includes(upload)) return
        const { Draft } = await cmd<{ Draft: DraftData }>({ AttachFile: { id: draft.id, revision: c.draft!.revision, file: upload.id, name: upload.name, mime: file.type || "application/octet-stream", size: file.size, parts } })
        c.draft = Draft
      }).catch((err: unknown) => {
        c.error = words(err, `Couldn’t attach “${file.name}”. Try again.`)
      }).finally(() => {
        c.uploads = c.uploads.filter((other) => other !== upload)
        paint(c)
      })
    }
    paint(c)
  }

  function removeFile(c: ComposeState, id: string): void {
    if (c.uploads.some((upload) => upload.id === id)) {
      c.uploads = c.uploads.filter((upload) => upload.id !== id)
      return paint(c)
    }
    const draft = c.draft
    if (!draft) return
    const before = draft.attachments
    draft.attachments = before.filter((file) => file.id !== id)
    c.touched.add("files")
    paint(c)
    void next(c, async () => {
      const { Draft } = await cmd<{ Draft: DraftData }>({ SaveDraft: { id: draft.id, revision: c.draft!.revision, from: null, fields: c.draft!.fields, files: before.filter((file) => file.id !== id).map((file) => file.id) } })
      c.draft = Draft
    }).catch((err: unknown) => {
      if (c.draft) c.draft.attachments = before
      c.error = words(err, "Couldn’t remove the file. Try again.")
    }).finally(() => paint(c))
  }

  // Leaving

  function remove(c: ComposeState): void {
    window.clearTimeout(c.timer)
    if (c.writer.phase === "writing") stop(c)
    if (c.writer.phase !== "resting") c.writer.phase = "resting"
    c.suggest = null
    state.composers = state.composers.filter((other) => other !== c)
    render()
  }

  /** Deletes the draft on the server, if there is one. */
  async function forget(c: ComposeState, leaving = false): Promise<void> {
    try {
      const draft = c.draft ?? await starting.get(c)
      if (!draft) return
      if (!leaving) await c.work
      await cmd({ DiscardDraft: { id: draft.id, revision: (c.draft ?? draft).revision } }, { keepalive: leaving })
      if (!leaving) await host.draftsChanged()
    } catch { /* It stays in Drafts, where it can be discarded again. */ }
  }

  function bringBack(c: ComposeState, error = ""): void {
    if (alive(c)) return
    if (c.place === "reply" && (state.screen !== "reader" || state.reader?.key.id !== c.parent?.id)) c.place = "window"
    c.size = "normal"
    c.error = error
    show(c)
    render()
    host.focus(c)
  }

  /** Keeps what was written, and nothing if nothing was. */
  function close(c: ComposeState): void {
    remove(c)
    if (untouched(c)) return void forget(c)
    if (!c.touched.size) return
    toast("Saved in Drafts")
    void save(c).then((saved) => saved ? host.draftsChanged() : bringBack(c, c.error))
  }

  function discard(c: ComposeState): void {
    remove(c)
    if (untouched(c)) return void forget(c)
    leaving.add(c)
    host.withUndo("Draft discarded", (now) => void forget(c, now).finally(() => leaving.delete(c)), () => {
      leaving.delete(c)
      bringBack(c)
    })
  }

  /** Not in Drafts and not gone yet */
  const leaving = new Set<ComposeState>()

  function problem(c: ComposeState): { text: string; field: RecipientField } | null {
    for (const field of RECIPIENTS) {
      const bad = parseRecipients(c[field]).find((address) => !isAddress(address))
      if (bad) return { text: `“${bad}” isn’t a full address. It should look like name@example.com.`, field }
    }
    return parseRecipients(c.toText).length ? null : { text: "Add someone in To first.", field: "toText" }
  }

  /** Closes at once, then waits. Nothing leaves while Undo is on screen. */
  function send(c: ComposeState): void {
    if (c.writer.phase === "writing") return
    if (c.uploads.length) {
      c.error = "Your files are still being attached. Send this in a moment."
      return paint(c)
    }
    for (const field of RECIPIENTS) if (readRecipients(c[field]).typing.trim()) finish(c, field)
    const wrong = problem(c)
    if (wrong) {
      c.error = wrong.text
      if (wrong.field !== "toText") c.copies = true
      paint(c)
      return host.focus(c, wrong.field)
    }
    remove(c)
    leaving.add(c)
    if (!c.draft) c.dirty = true
    const saved = save(c)
    host.withUndo("Sending…", (now) => void deliver(c, saved, now), () => {
      leaving.delete(c)
      bringBack(c)
    })
  }

  async function deliver(c: ComposeState, saved: Promise<boolean>, now: boolean): Promise<void> {
    try {
      // The page is closing. Only a request that starts right now gets out.
      if (!now && !(await saved)) return bringBack(c, c.error)
      if (!c.draft) return
      await cmd({ SendDraft: { id: c.draft.id, revision: c.draft.revision } }, { keepalive: now })
      toast(c.trackOpens ? "Sent. The first open will show in Tracked." : "Sent")
    } catch (err) {
      if (!(err instanceof AuthError)) bringBack(c, words(err, "Couldn’t send this message. It’s still here. Try again."))
    } finally {
      leaving.delete(c)
      void host.draftsChanged()
    }
  }

  // Drafting with AI

  const runs = new WeakMap<ComposeState, AbortController>()

  function ask(c: ComposeState): void {
    const { writer } = c
    if (writer.phase === "asking" || writer.phase === "writing") return
    // Those words became a draft. The next ones are a new request.
    if (writer.last) writer.wish = ""
    writer.problem = ""
    writer.phase = "asking"
    paint(c)
    host.focus(c, "wish")
  }

  function closeWriter(c: ComposeState): void {
    runs.get(c)?.abort()
    c.writer.problem = ""
    c.writer.phase = "resting"
    paint(c)
    host.focus(c, "body")
  }

  function wish(c: ComposeState, value: string): void {
    c.writer.wish = value
    paint(c)
  }

  async function write(c: ComposeState): Promise<void> {
    const { writer } = c, instruction = writer.wish.trim()
    if (writer.phase !== "asking" || !instruction) return
    const run = new AbortController(), before = { body: c.body, subject: c.subject }
    runs.set(c, run)
    writer.phase = "writing"
    writer.problem = ""
    paint(c)
    try {
      // An answer needs the message it answers, and the draft knows which one that is.
      const draft = c.parent ? await ready(c) : c.draft
      const readers = parseRecipients(c.toText).map(nameOf).filter((name): name is string => !!name)
      const { WrittenDraft } = await cmd<{ WrittenDraft: { body: string; subject: string | null } }>({ WriteDraft: {
        id: draft?.id ?? null, account: c.account, mode: c.mode, subject: c.subject, body: c.body, instruction, readers,
      } }, { signal: run.signal })
      if (run.signal.aborted) return
      if (!c.subject.trim() && WrittenDraft.subject) {
        c.subject = WrittenDraft.subject
        c.touched.add("subject")
      }
      c.body = WrittenDraft.body
      writer.last = { wish: instruction, before, after: c.body }
      writer.phase = "arriving"
      const { last } = writer
      window.setTimeout(() => { if (c.writer.last === last) arrived(c) }, arrivalTime(c.body) + 420)
      changed(c, "body")
      paint(c)
      if (!phone()) host.focus(c, "end")
    } catch (err) {
      if (run.signal.aborted || err instanceof AuthError) return
      writer.problem = words(err, "Couldn’t write the draft. Try again.")
      writer.phase = "asking"
      paint(c)
      host.focus(c, "wish")
    }
  }

  /** Back to the words, which are still there. */
  function stop(c: ComposeState): void {
    if (c.writer.phase !== "writing") return
    runs.get(c)?.abort()
    c.writer.phase = "asking"
    paint(c)
    host.focus(c, "wish")
  }

  /** The whole text is on the page. */
  function arrived(c: ComposeState): void {
    if (c.writer.phase !== "arriving") return
    c.writer.phase = "resting"
    paint(c)
  }

  /** Only while the text is still the model’s. After an edit it belongs to the person. */
  const canUndoWriting = (c: ComposeState) => (c.writer.phase === "resting" || c.writer.phase === "arriving") && !!c.writer.last && c.writer.last.after === c.body

  function undoWriting(c: ComposeState): void {
    const { last } = c.writer
    if (!last || !canUndoWriting(c)) return
    c.body = last.before.body
    c.subject = last.before.subject
    // Opening the bar again finds the same words.
    c.writer = { phase: "asking", wish: last.wish, problem: "", last: null }
    changed(c, "body")
    paint(c)
    host.focus(c, "wish")
  }

  // Windows

  function resize(c: ComposeState, to: ComposeState["size"]): void {
    if (to === "normal" || to === "large") {
      for (const other of state.composers) if (other !== c && other.place === "window" && (to === "large" || window.innerWidth < 1240)) other.size = "small"
    }
    c.size = to
    render()
    if (to !== "small") host.focus(c, "end")
  }

  function popOut(c: ComposeState): void {
    state.composers = state.composers.filter((other) => other !== c)
    c.place = "window"
    c.size = "normal"
    show(c)
    render()
    host.focus(c, "end")
  }

  /** The email it belongs to is gone from the page. */
  function leaveReader(): void {
    for (const c of state.composers.filter((other) => other.place === "reply")) close(c)
  }

  /** Something here would be lost if the page closed now. */
  const unsaved = (): boolean => [...state.composers, ...leaving].some((c) => c.uploads.length > 0 || c.saving !== null || (c.dirty && !c.draft))

  /** The page is closing. */
  function flush(): void {
    for (const c of state.composers) {
      if (!c.dirty || !c.draft || c.saving) continue
      const { id, revision } = c.draft
      void cmd({ SaveDraft: { id, revision, from: null, fields: { to: parseRecipients(c.toText), cc: parseRecipients(c.ccText), bcc: parseRecipients(c.bccText), subject: c.subject, body: c.body, track_opens: c.trackOpens } } }, { keepalive: true }).catch(() => {})
    }
  }

  return {
    start, open, save, edit, setFrom, senders, toggleTracking, changeMode, showCopies, editSubject, toggleQuote, removeQuote, type, finish, pick, removeRecipient,
    blurRecipients, moveSuggestion, closeSuggestions, attach, removeFile, close, discard, send, ask, closeWriter, wish, write, stop, arrived, canUndoWriting, undoWriting, resize, popOut, leaveReader, follow, unsaved, flush,
    focus: host.focus,
    /** Drafts on their way out do not belong in the list. */
    hides: (id: string) => [...leaving].some((c) => c.draft?.id === id),
    owner,
  }
}

async function base64(part: Blob): Promise<string> {
  const bytes = new Uint8Array(await part.arrayBuffer())
  let binary = ""
  for (let at = 0; at < bytes.length; at += 32768) binary += String.fromCharCode(...bytes.subarray(at, at + 32768))
  return btoa(binary)
}
