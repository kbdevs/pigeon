import "./styles/tokens.css"
import "./styles/app.css"
import "./styles/reader.css"
import "./styles/compose.css"
import "./styles/overlays.css"

import { startAuthentication, startRegistration, type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser"
import type { Actions } from "./actions"
import {
  AuthError, CommandFault, type SocketHandle, addAccount as postAccount, authenticationOptions, cmd, connectSocket, fetchFile, fetchInfo, finishOutlookConnection, logout,
  registrationOptions, settled, setUnauthorizedHandler, startOutlookConnection, vaultProof, verifyAuthentication, verifyRegistration,
} from "./api"
import { createComposers } from "./compose"
import { el, patch } from "./dom"
import { formatFault, isStaleFault } from "./format"
import { askMacApp, connectMacApp, inMacApp } from "./mac"
import { remember } from "./people"
import { CATEGORIES, draftCursorId, isDraftsScope, isInboxScope, placeTitle, threadCursorId, visibleThreads, wireScope } from "./state"
import { TEXT_SIZES, applyPrefs, isUiKind, loadPrefs, savePrefs } from "./theme"
import type {
  AppState, Category, ComposeState, ConvKey, DirectoryData, DraftData, DraftRowData, Prefs, ReaderWithBodiesData, SearchHit, SearchPageData, SortingRules, ThreadRow,
  ToastState, ViewData, ViewRow,
} from "./types"
import { UNDO_MS, commitHeld, dropHeld, hold, holding, undoLatest } from "./undo"
import { forgetLogos } from "./views/avatar"
import { renderWindows } from "./views/composer"
import { renderFolders } from "./views/folders"
import { categoryEntries, rowTools } from "./views/list"
import { renderLogin } from "./views/login"
import { closeMenu, menuOpen, openMenu } from "./views/menu"
import { renderPalette, renderPaletteList } from "./views/palette"
import { answers } from "./views/reader"
import { clearSettings, openAccountForm, openRenewForm, renderSettings } from "./views/settings"
import { renderShell, splits } from "./views/shell"

const PAGE_LIMIT = 40

const specialHash = window.location.hash.match(/^#(native|enroll)=(.*)$/)
const outlookHash = !specialHash && window.location.hash ? new URLSearchParams(window.location.hash.slice(1)) : null
let outlookCallback = outlookHash && (outlookHash.has("code") || outlookHash.has("error"))
  ? { code: outlookHash.get("code"), state: outlookHash.get("state"), error: outlookHash.has("error") } : null
let authRoute = specialHash ? { kind: specialHash[1] as "native" | "enroll", value: specialHash[2], valid: /^[A-Za-z0-9_-]{43}$/.test(specialHash[2]) } : null
if (specialHash || outlookCallback) history.replaceState(null, "", `${location.pathname}${location.search}`)

const state: AppState = {
  screen: "loading", info: null, dir: null, revision: 0, offline: false, checking: false,
  prefs: (() => {
    const prefs = loadPrefs(), layout = new URLSearchParams(window.location.search).get("ui")
    return isUiKind(layout) ? { ...prefs, layout } : prefs
  })(),
  scope: "@inboxes", tab: null, epoch: 1, view: null, rows: [], draftRows: [], nextCursor: null, loadingList: false, loadingMore: false, moreFailed: false, listError: "",
  cursorKey: null, selected: new Set(), searchQuery: null, searchHits: [], searchTotal: 0, searchNext: null, reader: null, composers: [],
  paletteOpen: false, paletteQuery: "", paletteIndex: 0, foundMail: { query: "", hits: [] }, foldersOpen: false, settingsOpen: false, toasts: [],
  loginError: "", loginNotice: "", loginBusy: false, nativeCallback: "",
}

applyPrefs(state.prefs)

const root = document.getElementById("app")!
let shellEl = root.appendChild(el("div", { class: "shell" }))
let windowsEl = document.body.appendChild(el("div", { class: "windows", id: "windows" }))
const overlaySlot = document.body.appendChild(el("div", { id: "overlay-slot" }))
let toastsEl = document.body.appendChild(el("div", { class: "toasts", "aria-live": "polite" }))
let overlayShown = ""
// Where the list was when an email covered it, for the way back
let listPlace: { key: string | undefined; top: number } | null = null

let socket: SocketHandle | null = null
let refreshTimer: number | null = null
let refreshing = false
let readerSeq = 0
let toastSeq = 0
let anchor: string | null = null
// The mailbox revisions that the list and the search results come from. Nothing has to load while they are current.
let rowsRevision = -1
let hitsRevision = -1

const signedIn = (): boolean => state.screen === "list" || state.screen === "reader"
const same = (a: ConvKey, b: ConvKey): boolean => a.account === b.account && a.id === b.id

// Painting

/** Brings the page in line with the state. Only what differs is repainted, so this is safe to call at any time. */
function render(): void {
  const filterFocused = document.activeElement?.closest("[data-inbox-tabs]") != null
  const before = root.querySelector<HTMLElement>(".list-scroll"), top = before?.scrollTop ?? 0

  const next = state.screen === "login" || (state.screen === "loading" && state.loginError)
    ? renderLogin(state, actions, authRoute?.kind === "enroll" ? "enroll" : "login", state.screen === "loading" ? openMailbox : undefined)
    : state.screen === "loading" ? el("div", { class: "shell is-centered" }, el("p", { class: "list-wait" }, "Connecting…")) : renderShell(state, actions, compose)
  next.inert = !!state.settingsOpen
  shellEl = patch(shellEl, next) as HTMLDivElement
  windowsEl = patch(windowsEl, signedIn() ? renderWindows(state, compose) : el("div", { class: "windows", id: "windows" })) as HTMLDivElement

  if (filterFocused) root.querySelector<HTMLElement>('[data-inbox-tabs] [aria-selected="true"]')?.focus({ preventScroll: true })
  const list = root.querySelector<HTMLElement>(".list-scroll")
  if (list && list !== before && listPlace && listPlace.key === list.dataset.key) list.scrollTop = listPlace.top
  if (state.screen === "list") listPlace = null
  else if (before) listPlace = { key: before.dataset.key, top }

  refreshOverlay()
  // Keep private subjects and account details out of the browser history.
  const unread = state.dir?.inbox.unread ?? 0
  document.title = signedIn() && unread ? `Pigeon (${unread.toLocaleString("en-US")})` : "Pigeon"
}

// What the open overlay was built from. While this stays the same, a refresh leaves it alone, with whatever someone types there.
function overlayContent(): string {
  const { paletteOpen, settingsOpen, foldersOpen, dir, draftRows, scope, prefs } = state
  return JSON.stringify([paletteOpen, settingsOpen && [settingsOpen, settingsOpen === "accounts" && [dir?.accounts, dir?.name], prefs], foldersOpen && [dir, draftRows.length, scope]])
}

function renderOverlay(): void {
  const next = state.paletteOpen ? renderPalette(state, actions) : state.settingsOpen ? renderSettings(state, actions) : state.foldersOpen ? renderFolders(state, actions) : null
  const now = overlaySlot.firstElementChild
  if (now && next) patch(now, next)
  else overlaySlot.replaceChildren(...(next ? [next] : []))
  overlayShown = overlayContent()
  shellEl.inert = !!state.settingsOpen
}

function refreshOverlay(): void {
  if (overlayContent() !== overlayShown) return renderOverlay()
  if (state.paletteOpen) paintPalette()
}

/** Commands depend on what is on the page behind them. The text in the search field and the chosen row stay. */
function paintPalette(): void {
  const list = document.getElementById("palette-list")
  if (!list) return
  const next = list.cloneNode(false) as HTMLElement
  renderPaletteList(next, state, actions)
  patch(list, next)
}

function paintToasts(): void {
  toastsEl = patch(toastsEl, el("div", { class: "toasts", "aria-live": "polite" }, ...state.toasts.map((toast) => el("div", { class: `toast is-${toast.tone}`, role: toast.tone === "bad" ? "alert" : "status", dataset: { key: String(toast.id) } },
    el("span", { class: "toast-text" }, toast.text),
    toast.action ? el("button", { class: "toast-action", type: "button", onClick: () => { dismissToast(toast.id); toast.action!.run() } }, toast.action.label) : null)))) as HTMLDivElement
}

function dismissToast(id: number): void {
  const left = state.toasts.filter((toast) => toast.id !== id)
  if (left.length === state.toasts.length) return
  state.toasts = left
  paintToasts()
}

function showToast(text: string, tone: ToastState["tone"] = "quiet", action?: ToastState["action"], ms = action ? UNDO_MS + 1000 : tone === "quiet" ? 3500 : 6000): () => void {
  const id = ++toastSeq
  // The newest is enough. Only a notice that still offers Undo stays beside it.
  state.toasts = [...state.toasts.filter((toast) => toast.action), { id, text, tone, action }].slice(-3)
  paintToasts()
  window.setTimeout(() => dismissToast(id), ms)
  return () => dismissToast(id)
}

/** Offers Undo first and does it for real afterwards. The notice goes when either happens. */
function withUndo(text: string, commit: (leaving: boolean) => void, undo: () => void): void {
  let gone = () => {}
  const take = hold((leaving) => { gone(); commit(leaving) }, () => { gone(); undo() })
  gone = showToast(text, "quiet", { label: "Undo", run: take })
}

function applyCursorDom(scrollIntoView: boolean): void {
  for (const row of root.querySelectorAll<HTMLElement>(".mail-row")) {
    const on = row.dataset.key === state.cursorKey
    if (row.classList.contains("is-cursor") !== on) {
      row.classList.toggle("is-cursor", on)
      row.setAttribute("aria-selected", String(on || state.selected.has(row.dataset.key ?? "")))
      const tools = on ? rowTools(state, actions, row.dataset.key!) : null
      row.querySelector(".row-tools")?.remove()
      if (tools) row.append(tools)
    }
    if (on && scrollIntoView) row.scrollIntoView({ block: "nearest" })
  }
}

function handleError(err: unknown, fallback: string): void {
  if (err instanceof AuthError) return
  showToast(err instanceof CommandFault ? formatFault(err.fault) : fallback, "bad")
}

// Writing

const compose = createComposers({
  state, render,
  paint(c) {
    const node = document.querySelector<HTMLElement>(`.composer[data-key="${c.id}"]`)
    if (!node) return
    if (c.place === "window") windowsEl = patch(windowsEl, renderWindows(state, compose)) as HTMLDivElement
    else render()
  },
  focus(c, what) { queueMicrotask(() => focusComposer(c, what)) },
  toast: showToast,
  withUndo,
  async draftsChanged() {
    await loadDraftRows()
    render()
  },
})

function focusComposer(c: ComposeState, what?: string): void {
  const node = document.querySelector<HTMLElement>(`.composer[data-key="${c.id}"]`)
  if (!node) return
  const body = node.querySelector<HTMLTextAreaElement>(".composer-text"), wish = node.querySelector<HTMLTextAreaElement>(".wish-text")
  const people = (field: string) => node.querySelector<HTMLInputElement>(`.people[data-key="${field}"] input`)
  const target = what === "wish" ? wish : what === "subject" ? node.querySelector<HTMLInputElement>(".composer-subject") : what?.endsWith("Text") ? people(what)
    : what ? body : wish && c.writer.phase === "asking" ? wish : !c.toText.trim() ? people("toText") : body
  target?.focus({ preventScroll: true })
  if (what === "end" && body) {
    body.setSelectionRange(body.value.length, body.value.length)
    body.closest(".composer-scroll")?.scrollTo({ top: body.offsetHeight })
  }
  if (c.place === "reply") node.scrollIntoView({ block: node.offsetHeight > (root.querySelector<HTMLElement>(".reader-scroll")?.clientHeight ?? 0) ? "start" : "nearest" })
}

// Signing in and out

function authErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && (err.name === "NotAllowedError" || err.name === "AbortError")) return "Passkey request canceled. Try again when you’re ready."
  return err instanceof Error && err.message ? err.message : fallback
}

function enterLogin(error = ""): void {
  clearSettings()
  closeMenu()
  dropHeld()
  forgetLogos()
  underway.clear()
  leaving.clear()
  state.epoch += 1
  readerSeq += 1
  rowsRevision = hitsRevision = -1
  listPlace = null
  if (refreshTimer !== null) window.clearTimeout(refreshTimer)
  refreshTimer = null
  socket?.close()
  socket = null
  Object.assign(state, {
    screen: "login", info: null, dir: null, view: null, rows: [], draftRows: [], nextCursor: null, loadingMore: false, moreFailed: false, revision: 0, scope: "@inboxes", tab: null, offline: false,
    cursorKey: null, selected: new Set(), searchQuery: null, searchHits: [], searchNext: null, reader: null, composers: [], paletteOpen: false, foundMail: { query: "", hits: [] }, settingsOpen: false,
    foldersOpen: false, toasts: [], loginError: error, loginNotice: "", loginBusy: false, nativeCallback: "",
  } satisfies Partial<AppState>)
  paintToasts()
  render()
}

setUnauthorizedHandler(() => enterLogin(""))

// Loading

// Accounts someone just removed. The server still has them until Undo is gone.
const leaving = new Set<string>()
const stays = (row: ViewRow) => "Heading" in row || !leaving.has(row.Thread.key.account)

function withoutLeaving(dir: DirectoryData): DirectoryData {
  if (!leaving.size) return dir
  const gone = dir.boxes.filter((box) => leaving.has(box.account) && dir.accounts.find((a) => a.info.id === box.account)?.in_inbox !== false)
  const inbox = gone.reduce((left, { count }) => ({ total: left.total - count.total, unread: left.unread - count.unread }), dir.inbox)
  return { ...dir, inbox, accounts: dir.accounts.filter((a) => !leaving.has(a.info.id)), boxes: dir.boxes.filter((box) => !leaving.has(box.account)) }
}

async function loadDirectory(): Promise<DirectoryData | null> {
  const session = state.info
  try {
    const { Directory } = await cmd<{ Directory: DirectoryData }>("Directory")
    if (!session || session !== state.info || !Directory) return null
    state.dir = withoutLeaving(Directory)
    state.revision = Math.max(state.revision, Directory.revision)
    return Directory
  } catch (err) {
    if (err instanceof AuthError) return null
    throw err
  }
}

async function loadDraftRows(): Promise<void> {
  const session = state.info
  try {
    const { DraftRows } = await cmd<{ DraftRows: DraftRowData[] }>({ DraftRows: { account: null, limit: 200 } })
    if (session && session === state.info) state.draftRows = DraftRows ?? []
  } catch { /* The next refresh tries again. */ }
}

type MailAction = "Archive" | "Trash" | { File: Category } | { Read: boolean } | { Star: boolean }

// What someone just did to a message, and when the server had done it too. An answer from before that still shows the old state.
interface Change { key: ConvKey; action: MailAction; done: number }
const underway = new Set<Change>()

/** Does this message still belong in the list that is open? */
function leaves(action: MailAction): boolean {
  if (action === "Archive" || action === "Trash") return true
  if (!("File" in action) || state.searchQuery !== null || !isInboxScope(state)) return false
  const tab = state.tab ?? state.view?.active_tab
  return tab !== "all" && tab !== action.File.toLowerCase()
}

function applyLocally(key: ConvKey, action: MailAction): void {
  if (leaves(action)) removeThreadLocally(key)
  else if (typeof action === "object") patchThreadLocally(key, "Read" in action ? { unread: !action.Read } : "Star" in action ? { starred: action.Star } : { category: action.File })
}

function keepUnderway(asked: number): void {
  for (const entry of underway) {
    if (entry.done <= asked) underway.delete(entry)
    else applyLocally(entry.key, entry.action)
  }
}

// A refresh asks for as many whole pages as the list has now, so new mail never pushes the oldest off its end.
function sameLength(rows: unknown[]): number {
  return Math.max(1, Math.ceil(rows.length / PAGE_LIMIT)) * PAGE_LIMIT
}

const listOnScreen = (): boolean => state.screen === "list" || (state.screen === "reader" && splits(state))

/** Adds a page below what is there. Mail that moved between two requests must not show up twice. */
function joinRows(rows: ViewRow[], page: ViewRow[]): ViewRow[] {
  const id = (row: ViewRow) => ("Heading" in row ? row.Heading.key : threadCursorId(row.Thread.key)), seen = new Set(rows.map(id))
  return [...rows, ...page.filter((row) => !seen.has(id(row)))]
}

// One answer holds 100 rows at most, so a long list takes several.
async function fetchView(epoch: number, from: string | null, count: number): Promise<ViewData> {
  const inbox = isInboxScope(state), route = { scope: wireScope(state), stack: null, all: false, tab: inbox ? state.tab : null, more: false, open: [], ...(inbox && state.prefs.unreadOnly ? { unread: true } : {}) }
  const ask = async (after: string | null, limit: number) => (await cmd<{ View: ViewData }>({ View: { preset: "splits", route, epoch, after, limit: Math.min(limit, 100), at_revision: null } })).View
  const view = await ask(from, count)
  while (view.next && view.rows.length < count && epoch === state.epoch) {
    const page = await ask(view.next, count - view.rows.length)
    view.rows = joinRows(view.rows, page.rows)
    view.next = page.next
  }
  return view
}

/** `quiet` keeps the list on the page, with everything that was loaded into it, until the new one is here. */
async function loadView(opts: { more?: boolean; quiet?: boolean } = {}): Promise<void> {
  const { more = false, quiet = false } = opts, epoch = ++state.epoch, asked = performance.now()
  if (more) state.loadingMore = true
  else if (!quiet) state.loadingList = true
  state.listError = ""
  if (!quiet && !more) render()
  try {
    const [view] = await Promise.all([
      more ? fetchView(epoch, state.nextCursor, PAGE_LIMIT) : fetchView(epoch, null, quiet ? sameLength(state.rows) : PAGE_LIMIT),
      isDraftsScope(state) && !more ? loadDraftRows() : Promise.resolve(),
    ])
    if (epoch !== state.epoch) return
    state.view = view
    state.revision = Math.max(state.revision, view.revision)
    if (isInboxScope(state) && !view.tabs.some((tab) => tab.id === state.tab)) state.tab = view.active_tab
    state.nextCursor = view.next ?? null
    state.rows = (more ? joinRows(state.rows, view.rows) : view.rows).filter(stays)
    if (!more) rowsRevision = view.revision
    // The rows above this page are older than it.
    else if (rowsRevision !== view.revision) scheduleRefresh()
    keepUnderway(asked)
    state.loadingList = state.loadingMore = false
    if (listOnScreen() && state.searchQuery === null) render()
  } catch (err) {
    loadFailed(err, epoch, { more, quiet })
  }
}

async function fetchSearch(epoch: number, text: string, from: string | null, count: number): Promise<SearchPageData> {
  const ask = async (after: string | null, limit: number) => (await cmd<{ SearchPage: SearchPageData }>({ SearchMail: { text, scope: "@live", limit: Math.min(limit, 100), after } })).SearchPage
  const found = await ask(from, count)
  while (found.more && found.hits.length < count && epoch === state.epoch) {
    const page = await ask(found.next, count - found.hits.length)
    Object.assign(found, { hits: joinHits(found.hits, page.hits), next: page.next, more: page.more })
  }
  return found
}

function joinHits(hits: SearchHit[], page: SearchHit[]): SearchHit[] {
  const seen = new Set(hits.map((hit) => threadCursorId(hit.row.key)))
  return [...hits, ...page.filter((hit) => !seen.has(threadCursorId(hit.row.key)))]
}

async function loadSearch(query: string, opts: { more?: boolean; quiet?: boolean } = {}): Promise<void> {
  const { more = false, quiet = false } = opts, epoch = ++state.epoch, asked = performance.now()
  if (more) state.loadingMore = true
  else if (!quiet) Object.assign(state, { loadingList: true, searchHits: [], searchTotal: 0, searchNext: null, cursorKey: null })
  state.listError = ""
  if (!quiet && !more) render()
  try {
    const page = more ? await fetchSearch(epoch, query, state.searchNext, PAGE_LIMIT) : await fetchSearch(epoch, query, null, sameLength(state.searchHits))
    if (epoch !== state.epoch) return
    state.revision = Math.max(state.revision, page.revision)
    state.searchHits = more ? joinHits(state.searchHits, page.hits) : page.hits
    state.searchTotal = page.total
    state.searchNext = page.more ? page.next : null
    if (!more) hitsRevision = page.revision
    else if (hitsRevision !== page.revision) scheduleRefresh()
    keepUnderway(asked)
    state.loadingList = state.loadingMore = false
    if (listOnScreen()) render()
  } catch (err) {
    loadFailed(err, epoch, { more, quiet })
  }
}

function loadFailed(err: unknown, epoch: number, { more, quiet }: { more: boolean; quiet: boolean }): void {
  if (epoch !== state.epoch || err instanceof AuthError) return
  // A refresh that fails leaves the list as it is. The next one tries again.
  if (more) state.moreFailed = true
  else if (!quiet || state.loadingList) state.listError = err instanceof CommandFault ? formatFault(err.fault) : "Check your connection and try again."
  state.loadingList = state.loadingMore = false
  if (listOnScreen()) render()
}

/** Loads the list or the search results again without showing that it does. */
function reloadList(): Promise<void> {
  return state.searchQuery !== null ? loadSearch(state.searchQuery, { quiet: true }) : loadView({ quiet: true })
}

function scheduleRefresh(): void {
  if (refreshTimer !== null) return
  refreshTimer = window.setTimeout(async () => {
    refreshTimer = null
    if (!signedIn()) return
    // One at a time, and never in the middle of something someone asked for.
    if (refreshing || state.loadingList || state.loadingMore) return scheduleRefresh()
    refreshing = true
    try { await refresh() } catch { /* The next notice tries again. */ } finally { refreshing = false }
  }, 300)
}

async function refresh(): Promise<void> {
  const dir = await loadDirectory()
  if (!dir) return
  // The server also sends a notice when it only wants this page to call again. Then nothing here is out of date.
  const current = dir.revision === (state.searchQuery !== null ? hitsRevision : rowsRevision)
  if (!current) await Promise.all([reloadList(), isDraftsScope(state) ? null : loadDraftRows()])
  void compose.follow()
  if (state.reader?.page && state.reader.page.revision !== dir.revision) await loadReader(state.reader.key, true)
  // Counts, and labels that depend on the time
  if (state.view) state.view.clock.now_ms = Date.now()
  if (!current || listOnScreen()) render()
}

// Reading

function openConversation(key: ConvKey, row: ThreadRow | null, order?: ConvKey[]): void {
  readerSeq++
  compose.leaveReader()
  state.screen = "reader"
  state.foldersOpen = false
  state.cursorKey = threadCursorId(key)
  state.reader = {
    key, row, order: order ?? visibleThreads(state).map((item) => item.key), backLabel: state.searchQuery !== null ? "search" : placeTitle(state),
    loading: true, error: "", page: null, bodies: new Map(), copiedCode: null, showQuoted: new Set(), imagesAllowed: new Set(), otherView: new Set(), details: new Set(), downloading: new Map(),
  }
  if (row) remember({ name: row.facts.sender, address: row.facts.sender_address })
  render()
  void loadReader(key)
  void bringDraft(key)
}

async function loadReader(key: ConvKey, quiet = false): Promise<void> {
  const seq = readerSeq, reader = state.reader
  if (!reader || !same(reader.key, key)) return
  try {
    const { ReaderWithBodies: { page, bodies } } = await cmd<{ ReaderWithBodies: ReaderWithBodiesData }>({ ReaderWithBodies: { key, after: null, bodies: null } })
    if (seq !== readerSeq || state.reader !== reader) return
    state.revision = Math.max(state.revision, page.revision)
    reader.page = page
    reader.loading = false
    reader.error = ""
    for (const [id, rich] of bodies ?? []) if (rich?.html) reader.bodies.set(id, rich.html)
    for (const { header } of page.messages) for (const person of [header.from, ...(header.to ?? []), ...(header.cc ?? [])]) remember(person)
    for (const entry of underway) if (same(entry.key, key)) applyLocally(key, entry.action)
    if (!quiet && page.messages.some((message) => message.header.unread)) void submit([key], { Read: true }, { opened: true, silent: true })
    render()
  } catch (err) {
    if (seq !== readerSeq || state.reader !== reader || err instanceof AuthError || quiet) return
    reader.loading = false
    reader.error = err instanceof CommandFault ? formatFault(err.fault) : "Couldn’t load this message. Check your connection and try again."
    render()
  }
}

/** An answer that was started earlier waits under its message. */
async function bringDraft(key: ConvKey): Promise<void> {
  const seq = readerSeq, saved = state.draftRows.find((row) => row.conversation === key.id && !compose.hides(row.id))
  if (!saved || state.composers.some((c) => c.draft?.id === saved.id)) return
  try {
    const { Draft } = await cmd<{ Draft: DraftData }>({ GetDraft: saved.id })
    if (seq === readerSeq && !state.composers.some((c) => c.parent?.id === key.id)) compose.open(Draft, "reply", false)
  } catch { /* It is still in Drafts. */ }
}

function removeThreadLocally(key: ConvKey): void {
  const id = threadCursorId(key), before = cursorIds(), at = state.cursorKey === id ? before.indexOf(id) : -1
  const gone = visibleThreads(state).find((item) => threadCursorId(item.key) === id)
  if (!gone) return
  state.rows = state.rows.filter((row) => "Heading" in row || threadCursorId(row.Thread.key) !== id)
  const hits = state.searchHits.length
  state.searchHits = state.searchHits.filter((hit) => threadCursorId(hit.row.key) !== id)
  if (state.searchHits.length < hits) state.searchTotal = Math.max(0, state.searchTotal - 1)
  state.selected.delete(id)
  if (gone.facts.unread) countUnread(key, -1)
  if (state.view) state.view.rows_total = Math.max(0, state.view.rows_total - 1)
  if (at < 0) return
  const after = cursorIds()
  state.cursorKey = after.length ? after[Math.min(at, after.length - 1)] : null
}

function countUnread(key: ConvKey, by: number): void {
  const active = state.tab ?? state.view?.active_tab
  for (const tab of state.view?.tabs ?? []) if (tab.id === active || tab.id === "all") tab.unread = Math.max(0, tab.unread + by)
  const box = state.dir?.boxes.find((other) => other.account === key.account && other.role === "inbox")
  if (box) box.count.unread = Math.max(0, box.count.unread + by)
  if (state.dir && state.dir.accounts.find((a) => a.info.id === key.account)?.in_inbox !== false) state.dir.inbox.unread = Math.max(0, state.dir.inbox.unread + by)
}

function patchThreadLocally(key: ConvKey, change: { unread?: boolean; starred?: boolean; category?: string }): void {
  const id = threadCursorId(key), reader = state.reader && same(state.reader.key, key) ? state.reader : null
  const rows = new Set([...state.rows.flatMap((row) => ("Thread" in row ? [row.Thread] : [])), ...state.searchHits.map((hit) => hit.row), ...(reader?.row ? [reader.row] : [])].filter((item) => threadCursorId(item.key) === id))
  if (change.unread !== undefined && [...rows].some((item) => item.facts.unread !== change.unread)) countUnread(key, change.unread ? 1 : -1)
  for (const { facts } of rows) Object.assign(facts, change)
  for (const { header } of reader?.page?.messages ?? []) {
    if (change.unread !== undefined) header.unread = change.unread
    if (change.starred !== undefined) header.starred = change.starred
  }
}

// Doing things to mail

const pause = (ms: number) => new Promise((done) => window.setTimeout(done, ms))

interface SubmitOptions { opened?: boolean; silent?: boolean; leaving?: boolean }

/** The page shows a change at once. */
function showChanges(keys: ConvKey[], action: MailAction): Change[] {
  return keys.map((key) => {
    const change: Change = { key, action, done: Infinity }
    underway.add(change)
    applyLocally(key, action)
    return change
  })
}

/** Returns what went wrong, or null. */
async function saveChange(change: Change, opts: SubmitOptions): Promise<unknown> {
  const { key, action } = change
  for (let attempt = 0; ; attempt++) {
    try {
      await cmd({ SubmitMail: { key, scope: state.searchQuery !== null ? "@live" : state.scope, revision: state.revision, action, ...(opts.opened ? { opened: true } : {}) } }, { keepalive: opts.leaving })
      change.done = performance.now()
      return null
    } catch (err) {
      // An account that is being checked asks to wait. That takes a few seconds.
      const busy = err instanceof CommandFault && (isStaleFault(err.fault) || /syncing/i.test(formatFault(err.fault)))
      if (busy && attempt < 8 && !opts.leaving) {
        await pause(1000 + attempt * 500)
        if (signedIn()) continue
      }
      underway.delete(change)
      return err
    }
  }
}

/** All at once, because the server takes the ones for one account to the provider together. Returns whether any worked. */
async function saveChanges(changes: Change[], opts: SubmitOptions = {}): Promise<boolean> {
  const accounts = [...new Set(changes.map((change) => change.key.account))].map((account) => changes.filter((change) => change.key.account === account))
  const worked = await Promise.all(accounts.map(async (group) => {
    const problems = (await Promise.all(group.map((change) => saveChange(change, opts)))).filter((problem) => problem !== null)
    if (problems.length && signedIn()) {
      if (!opts.silent) handleError(problems[0], "Couldn’t reach Pigeon. Check your connection and try again.")
      // Show what the server has.
      void reloadList()
    }
    return problems.length < group.length
  }))
  return worked.some(Boolean)
}

const submit = (keys: ConvKey[], action: MailAction, opts?: SubmitOptions) => saveChanges(showChanges(keys, action), opts)

const count = (keys: ConvKey[]) => keys.length === 1 ? "" : `${keys.length} messages `
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** The rows leave at once. The provider hears about it when Undo is gone. */
function submitWithUndo(keys: ConvKey[], action: "Archive" | "Trash" | { File: Category }): void {
  if (!keys.length) return
  const threads = visibleThreads(state), before = keys.map((key) => threads.find((item) => same(item.key, key)) ?? (state.reader && same(state.reader.key, key) ? state.reader.row : null))
  const was = before.map((item) => item?.facts.category ?? null), changes = showChanges(keys, action)
  state.selected.clear()
  if (state.reader && keys.some((key) => same(key, state.reader!.key)) && leaves(action)) leaveReader()
  render()

  const text = action === "Archive" ? `${capital(count(keys) + "archived")}` : action === "Trash" ? `${capital(count(keys) + "moved to Trash")}` : `${capital(count(keys) + "moved to " + action.File)}`
  const commit = async (leaving: boolean) => {
    const worked = await saveChanges(changes, { leaving, silent: leaving })
    if (leaving) return
    if (typeof action === "object" && worked) void learnSorting()
    render()
  }
  withUndo(text, (leaving) => void commit(leaving), () => {
    for (const change of changes) underway.delete(change)
    before.forEach((item, i) => { if (item) putBack(item, was[i]) })
    state.cursorKey = threadCursorId(keys[0])
    render()
    void reloadList()
  })
}

/** Back in its old place, without waiting for the server. */
function putBack(item: ThreadRow, category: string | null): void {
  item.facts.category = category
  const id = threadCursorId(item.key)
  if (state.searchQuery !== null || state.rows.some((row) => "Thread" in row && threadCursorId(row.Thread.key) === id)) return
  const at = state.rows.findIndex((row) => "Thread" in row && row.Thread.facts.date < item.facts.date)
  state.rows.splice(at < 0 ? state.rows.length : at, 0, { Thread: item })
  if (item.facts.unread) countUnread(item.key, 1)
}

let learning = false
let movedMore = false

/** After a move, the server rewrites its sorting rules so similar mail goes the same way. Says what it learned. */
async function learnSorting(): Promise<void> {
  movedMore = true
  if (learning) return
  learning = true
  try {
    while (movedMore) {
      movedMore = false
      // Several moves can become several lessons.
      for (;;) {
        const { Learned } = await cmd<{ Learned: { note: string } | null }>({ LearnSorting: null })
        if (!Learned || !signedIn()) break
        showToast(Learned.note, "quiet", undefined, 6000)
      }
    }
  } catch { /* The server goes on by itself with the next check. */ } finally { learning = false }
}

function leaveReader(): void {
  compose.leaveReader()
  readerSeq++
  state.screen = "list"
  state.reader = null
}

// The keys the cursor walks through, in the order of the list

function cursorIds(): string[] {
  if (isDraftsScope(state) && state.searchQuery === null) return state.draftRows.filter((row) => !compose.hides(row.id)).map((row) => draftCursorId(row.id))
  return visibleThreads(state).map((item) => threadCursorId(item.key))
}

const cursorThread = (): ThreadRow | null => visibleThreads(state).find((item) => threadCursorId(item.key) === state.cursorKey) ?? null

function moveCursor(step: number): void {
  const ids = cursorIds()
  if (!ids.length) return
  const at = state.cursorKey ? ids.indexOf(state.cursorKey) : -1
  state.cursorKey = at < 0 ? ids[step > 0 ? 0 : ids.length - 1] : ids[Math.max(0, Math.min(ids.length - 1, at + step))]
  applyCursorDom(true)
}

function setPrefs(change: Partial<Prefs>): void {
  state.prefs = { ...state.prefs, ...change }
  savePrefs(state.prefs)
  applyPrefs(state.prefs)
  render()
}

let lookup = 0

const actions: Actions = {
  async login() {
    Object.assign(state, { loginBusy: true, loginError: "", loginNotice: "" })
    render()
    try {
      if (inMacApp) {
        await askMacApp("signIn")
        return await openMailbox()
      }
      const native = authRoute?.kind === "native" && authRoute.valid ? authRoute.value : undefined, options = await authenticationOptions(native)
      options.extensions = { ...options.extensions, prf: { eval: { first: new TextEncoder().encode("Pigeon mail vault v1") } } } as PublicKeyCredentialRequestOptionsJSON["extensions"]
      const response = await startAuthentication({ optionsJSON: options }), result = await verifyAuthentication(response, await vaultProof(response))
      if (!native) return await openMailbox()
      if (!result.code || !/^[A-Za-z0-9_-]{43}$/.test(result.code)) throw new Error("Pigeon did not return a sign-in code.")
      state.nativeCallback = `pigeon-mail://auth?code=${encodeURIComponent(result.code)}`
      state.loginNotice = "Passkey confirmed. Open Pigeon to finish signing in."
      state.loginBusy = false
      render()
      window.location.assign(state.nativeCallback)
    } catch (err) {
      state.loginBusy = false
      state.loginError = authErrorMessage(err, "Couldn’t sign in. Try again.")
      render()
    }
  },

  async enroll() {
    if (authRoute?.kind !== "enroll" || !authRoute.valid || state.loginBusy) return
    Object.assign(state, { loginBusy: true, loginError: "", loginNotice: "" })
    render()
    try {
      await verifyRegistration(await startRegistration({ optionsJSON: await registrationOptions(authRoute.value) }))
      authRoute = null
      state.loginNotice = "Passkey created. You can now sign in."
    } catch (err) {
      state.loginError = authErrorMessage(err, "Couldn’t create your passkey.") + " Open your passkey setup link and try again."
    }
    state.loginBusy = false
    render()
  },

  async logout() {
    commitHeld()
    try {
      await logout()
      void askMacApp("signedOut").catch(() => {})
      enterLogin("")
    } catch {
      showToast("You’re still signed in. Check your connection and try again.", "bad")
    }
  },

  async addAccount(provider, address, password, alias) {
    const { updated } = await postAccount({ provider, address, password, ...(provider === "icloud" && alias ? { alias } : {}) })
    showToast(updated ? "New app password saved" : `${address} added. Its mail arrives in a moment.`)
    await Promise.allSettled([loadDirectory(), loadView({ quiet: true })])
    render()
  },

  async setInInbox(account, shown) {
    const entry = state.dir?.accounts.find((a) => a.info.id === account)
    if (!entry) return
    entry.in_inbox = shown
    render()
    try {
      await cmd({ ShowInInbox: { account, shown } })
    } catch (err) {
      if (err instanceof AuthError) return
      showToast("Couldn’t change Inbox. Check your connection and try again.", "bad")
    }
    await Promise.allSettled([loadDirectory(), loadView({ quiet: true })])
    render()
  },

  renewAccount(account) {
    if (account.provider === "outlook") return void actions.connectOutlook()
    openRenewForm(account.info.id)
    actions.openSettings("accounts")
    queueMicrotask(() => document.getElementById("renew-password")?.focus())
  },

  removeAccount(account) {
    const entry = state.dir?.accounts.find((a) => a.info.id === account)
    if (!entry || !state.dir) return
    const showing = state.dir.boxes.some((box) => box.account === account && box.id === state.scope)
    const done = async () => {
      leaving.delete(account)
      await Promise.allSettled([loadDirectory(), loadView({ quiet: true }), loadDraftRows()])
      render()
    }
    leaving.add(account)
    state.dir = withoutLeaving(state.dir)
    state.rows = state.rows.filter(stays)
    if (state.reader?.key.account === account) leaveReader()
    if (showing) actions.openScope("@inboxes")
    render()
    withUndo(`${entry.info.address} removed`, (now) => void cmd({ RemoveAccount: { account } }, { keepalive: now })
      .catch((err: unknown) => handleError(err, "Couldn’t remove the account. Check your connection and try again.")).then(() => now ? undefined : done()), () => void done())
  },

  async setName(name) {
    if (!state.dir || name.trim() === (state.dir.name ?? "")) return
    const before = state.dir.name
    state.dir.name = name.trim()
    try {
      await cmd({ SetName: { name } })
      showToast(name.trim() ? "Name saved" : "Name removed")
    } catch (err) {
      if (state.dir) state.dir.name = before
      handleError(err, "Couldn’t save your name. Check your connection and try again.")
      throw err
    }
  },

  async connectOutlook() {
    if (state.info?.outlook !== true) return
    try {
      const authorize = new URL((await startOutlookConnection()).url)
      if (authorize.origin !== "https://login.microsoftonline.com" || authorize.pathname !== "/common/oauth2/v2.0/authorize" || authorize.username || authorize.password || authorize.hash)
        throw new Error("Pigeon returned an invalid Outlook sign-in address.")
      window.location.assign(authorize.href)
    } catch (err) {
      handleError(err, "Couldn’t connect Outlook. Try again.")
    }
  },

  openAddAccount() {
    openAccountForm()
    actions.openSettings("accounts")
    queueMicrotask(() => document.getElementById("account-address")?.focus())
  },

  regroup() {
    render()
    if (state.scope.startsWith("@group/")) void loadView({ quiet: true })
  },

  openScope(scope, tab = null) {
    leaveReader()
    Object.assign(state, { scope, tab, searchQuery: null, searchHits: [], searchNext: null, rows: [], nextCursor: null, moreFailed: false, cursorKey: null, foldersOpen: false })
    state.selected.clear()
    rowsRevision = -1
    void loadView()
  },

  selectTab(tab) {
    const again = isInboxScope(state) && state.tab === tab && state.searchQuery === null
    if (!isInboxScope(state)) state.scope = "@inboxes"
    leaveReader()
    if (again) return render()
    Object.assign(state, { tab, searchQuery: null, searchHits: [], rows: [], nextCursor: null, moreFailed: false, cursorKey: null })
    state.selected.clear()
    rowsRevision = -1
    void loadView()
  },

  toggleUnreadOnly() {
    Object.assign(state, { rows: [], nextCursor: null, moreFailed: false, cursorKey: null })
    state.selected.clear()
    setPrefs({ unreadOnly: !state.prefs.unreadOnly })
    if (!isInboxScope(state) || state.searchQuery !== null) actions.openScope("@inboxes", state.tab)
    else void loadView()
  },

  toggleFolders() {
    state.foldersOpen = !state.foldersOpen
    render()
  },
  closeFolders() {
    if (!state.foldersOpen) return
    state.foldersOpen = false
    render()
  },

  openSettings(page = "general") {
    Object.assign(state, { settingsOpen: page, paletteOpen: false, foldersOpen: false })
    render()
  },
  closeSettings() {
    if (!state.settingsOpen) return
    clearSettings()
    state.settingsOpen = false
    render()
  },

  openPalette() {
    closeMenu()
    Object.assign(state, { paletteOpen: true, paletteQuery: "", paletteIndex: 0, settingsOpen: false, foldersOpen: false, foundMail: { query: "", hits: [] } })
    renderOverlay()
  },
  closePalette() {
    if (!state.paletteOpen) return
    state.paletteOpen = false
    renderOverlay()
  },
  setPaletteQuery(query) {
    state.paletteQuery = query
    state.paletteIndex = 0
    paintPalette()
    document.getElementById("palette-list")?.scrollTo({ top: 0 })
    const run = ++lookup, text = query.trim()
    if (text.length < 2) return
    window.setTimeout(async () => {
      if (run !== lookup) return
      try {
        const { SearchPage } = await cmd<{ SearchPage: SearchPageData }>({ SearchMail: { text, scope: "@live", limit: 6, after: null } })
        if (run !== lookup || !state.paletteOpen) return
        state.foundMail = { query: text, hits: SearchPage.hits }
        paintPalette()
      } catch { /* Enter still searches. */ }
    }, 130)
  },
  setPaletteIndex(index, scroll = false) {
    if (state.paletteIndex === index) return
    state.paletteIndex = index
    for (const row of document.querySelectorAll<HTMLElement>("#palette-list .palette-row")) {
      const on = Number(row.dataset.index) === index
      row.classList.toggle("is-active", on)
      row.setAttribute("aria-selected", String(on))
      if (on && scroll) row.scrollIntoView({ block: "nearest" })
    }
  },

  setCursor(key) {
    if (state.cursorKey === key) return
    state.cursorKey = key
    applyCursorDom(false)
  },
  openThread(thread) {
    state.selected.clear()
    openConversation(thread.key, thread)
  },

  async openDraftRow(row) {
    // An answer opens under its message, where the conversation is.
    if (row.conversation && !state.composers.some((c) => c.draft?.id === row.id)) {
      const order = visibleThreads(state).map((item) => item.key)
      return openConversation({ account: row.account, id: row.conversation }, null, order)
    }
    try {
      const { Draft } = await cmd<{ Draft: DraftData }>({ GetDraft: row.id })
      compose.open(Draft, "window")
      render()
    } catch (err) {
      handleError(err, "Couldn’t open this draft. Check your connection and try again.")
    }
  },

  discardDraftRow(row) {
    const at = state.draftRows.indexOf(row), open = state.composers.find((c) => c.draft?.id === row.id)
    if (open) return compose.discard(open)
    state.draftRows = state.draftRows.filter((other) => other !== row)
    render()
    withUndo("Draft discarded", (leaving) => void cmd({ DiscardDraft: { id: row.id, revision: row.revision } }, { keepalive: leaving })
      .catch((err: unknown) => handleError(err, "Couldn’t discard the draft. Try again.")).then(loadDraftRows), () => {
      state.draftRows.splice(Math.max(0, at), 0, row)
      render()
    })
  },
  hidesDraft: (id) => compose.hides(id),

  loadMore(again = false) {
    if (state.loadingMore || state.loadingList || (state.moreFailed && !again)) return
    if (state.searchQuery !== null ? !state.searchNext : !state.nextCursor) return
    state.moreFailed = false
    if (again) render()
    void (state.searchQuery !== null ? loadSearch(state.searchQuery, { more: true }) : loadView({ more: true }))
  },
  tryAgain() {
    void (state.searchQuery !== null ? loadSearch(state.searchQuery) : loadView())
  },

  runSearch(query) {
    const text = query.trim()
    if (!text) return actions.exitSearch()
    leaveReader()
    state.selected.clear()
    state.searchQuery = text
    state.moreFailed = state.foldersOpen = state.settingsOpen = false
    void loadSearch(text)
  },
  exitSearch() {
    if (state.searchQuery === null) return
    Object.assign(state, { searchQuery: null, searchHits: [], searchNext: null, searchTotal: 0, cursorKey: null, listError: "" })
    state.selected.clear()
    // The mailbox did not follow along behind the search.
    if (rowsRevision !== state.revision) void loadView({ quiet: rowsRevision >= 0 })
    render()
  },

  async checkNow() {
    if (state.checking) return
    state.checking = true
    showToast("Checking mail…")
    try {
      await cmd({ CheckNow: null })
      const dir = await loadDirectory()
      await reloadList()
      const failed = dir?.accounts.find((account) => account.needs_sign_in) ?? dir?.accounts.find((account) => account.trouble)
      showToast(failed ? `${failed.info.address}: ${failed.trouble}` : "You’re up to date", failed ? "warn" : "quiet",
        failed?.needs_sign_in ? { label: failed.provider === "outlook" ? "Connect" : "New password", run: () => actions.renewAccount(failed) } : undefined)
    } catch (err) {
      handleError(err, "Couldn’t check mail. Check your connection and try again.")
    } finally {
      state.checking = false
      render()
    }
  },

  select(id, range = false) {
    const ids = cursorIds(), from = anchor ? ids.indexOf(anchor) : -1, to = ids.indexOf(id)
    if (id.startsWith("draft:") || to < 0) return
    if (range && from >= 0) for (const other of ids.slice(Math.min(from, to), Math.max(from, to) + 1)) state.selected.add(other)
    else if (!state.selected.delete(id)) state.selected.add(id)
    anchor = id
    state.cursorKey = id
    render()
  },
  selectAll() {
    for (const item of visibleThreads(state)) state.selected.add(threadCursorId(item.key))
    render()
  },
  clearSelection() {
    state.selected.clear()
    render()
  },
  selectedKeys: () => visibleThreads(state).filter((item) => state.selected.has(threadCursorId(item.key))).map((item) => item.key),

  archive: (keys) => submitWithUndo(keys, "Archive"),
  trash: (keys) => submitWithUndo(keys, "Trash"),
  file: (keys, category) => submitWithUndo(keys, { File: category }),
  setRead(keys, read) {
    // Someone who marks a message as unread is done with it for now.
    if (!read && state.reader && keys.some((key) => same(key, state.reader!.key))) leaveReader()
    void submit(keys, { Read: read })
    state.selected.clear()
    render()
  },
  toggleStar(key, starred) {
    void submit([key], { Star: !starred })
    render()
  },

  backFromReader() {
    leaveReader()
    render()
  },
  openNeighbor(step) {
    const reader = state.reader
    if (!reader) return
    const at = reader.order.findIndex((key) => same(key, reader.key)), key = reader.order[at + step]
    if (at < 0 || !key) return
    const row = visibleThreads(state).find((item) => same(item.key, key)) ?? null
    openConversation(key, row, reader.order)
    applyCursorDom(true)
  },
  openAgain() {
    if (!state.reader) return
    Object.assign(state.reader, { error: "", loading: true })
    render()
    void loadReader(state.reader.key)
  },
  toggleQuoted(id) {
    const shown = state.reader?.showQuoted
    if (shown && !shown.delete(id)) shown.add(id)
    render()
  },
  toggleView(id) {
    const other = state.reader?.otherView
    if (other && !other.delete(id)) other.add(id)
    render()
  },
  toggleDetails(id) {
    const open = state.reader?.details
    if (open && !open.delete(id)) open.add(id)
    render()
  },
  showImages(id) {
    state.reader?.imagesAllowed.add(id)
    render()
  },
  copyCode(code) {
    if (state.reader) state.reader.copiedCode = code
    actions.copyText(code, "Code copied")
    render()
  },
  async copyText(text, notice) {
    try {
      await navigator.clipboard.writeText(text)
      showToast(notice)
    } catch {
      showToast(`Couldn’t copy it. Here it is: ${text}`, "warn", undefined, 12000)
    }
  },

  async downloadAttachment(key, message, file) {
    const reader = state.reader, id = `${message}\x1f${file.id}`
    if (!file.downloadable) return void showToast("This file is too large to open here. Open the message with your mail provider.", "warn")
    if (!reader || reader.downloading.has(id)) return
    let painted = performance.now()
    reader.downloading.set(id, 0)
    render()
    try {
      const bytes = await fetchFile(key, file.id, (here) => {
        // The size comes from the mail provider and is a little too high.
        reader.downloading.set(id, Math.min(here / Math.max(file.size, 1), 1))
        if (performance.now() - painted < 120 || state.reader !== reader) return
        painted = performance.now()
        render()
      })
      const url = URL.createObjectURL(new Blob([bytes], { type: file.mime || "application/octet-stream" }))
      const link = document.body.appendChild(el("a", { href: url, download: file.name || "attachment" }))
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
    } catch (err) {
      handleError(err, `Couldn’t download “${file.name}”. Try again.`)
    } finally {
      reader.downloading.delete(id)
      render()
    }
  },

  startDraft(mode, options = {}) {
    if (mode === "New") {
      const box = state.dir?.boxes.find((other) => other.id === state.scope), senders = (state.dir?.accounts ?? []).filter((a) => a.rights.can_send)
      const account = box?.account || (senders.find((a) => a.in_inbox !== false) ?? senders[0])?.info.id
      if (!account) return actions.openAddAccount()
      const { to, cc, subject, body, ai } = options
      return void compose.start("New", { account, to, cc, subject, body, ai })
    }
    const row = options.row ?? (state.reader ? state.reader.row : cursorThread()), key = options.row?.key ?? state.reader?.key ?? row?.key
    if (!key) return void showToast("Select a message first")
    // The answer goes under the message, so the message opens first.
    if (!state.reader || !same(state.reader.key, key)) openConversation(key, row)
    const header = state.reader?.page?.messages.at(-1)?.header ?? null
    compose.start(mode === "ReplyAll" && header && !answers(header, state).some((way) => way.mode === "ReplyAll") ? "Reply" : mode, { account: key.account, parent: key, header, row, ai: options.ai })
  },

  async sortingRules(action) {
    return (await cmd<{ SortingRules: SortingRules }>({ SortingRules: { action } })).SortingRules
  },
  setDensity: (density) => setPrefs({ density }),
  setTextSize: (textSize) => setPrefs({ textSize }),
  setLayout: (layout) => setPrefs({ layout }),
  setImages: (images) => setPrefs({ images }),
}

// Keyboard

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) && (target as HTMLInputElement).type !== "checkbox" || target.isContentEditable)
}

/** The messages a key acts on: everything selected, the open one, or the one under the cursor. */
function targets(): { keys: ConvKey[]; unread: boolean; row: ThreadRow | null } {
  const selected = actions.selectedKeys(), row = state.reader ? state.reader.row : cursorThread(), key = state.reader?.key ?? row?.key
  if (selected.length && !state.reader) return { keys: selected, unread: visibleThreads(state).some((item) => state.selected.has(threadCursorId(item.key)) && item.facts.unread), row: null }
  return { keys: key ? [key] : [], unread: state.reader?.page?.messages.at(-1)?.header.unread ?? row?.facts.unread ?? false, row }
}

/** What each letter does right now. The Mac app’s menus use them too. */
function letters(): Record<string, (() => void) | undefined> {
  const { keys, unread, row } = targets(), reading = state.screen === "reader"
  return {
    c: () => actions.startDraft("New"), "/": actions.openPalette, z: () => { if (!undoLatest()) showToast("Nothing to undo") },
    j: () => reading ? actions.openNeighbor(1) : moveCursor(1), k: () => reading ? actions.openNeighbor(-1) : moveCursor(-1),
    ArrowDown: reading && !splits(state) ? undefined : () => moveCursor(1), ArrowUp: reading && !splits(state) ? undefined : () => moveCursor(-1),
    Enter: state.cursorKey && listOnScreen() ? openCursor : undefined, o: state.cursorKey && !reading ? openCursor : undefined,
    x: !reading && state.cursorKey ? () => actions.select(state.cursorKey!) : undefined,
    ...(keys.length ? {
      e: () => actions.archive(keys), "#": () => actions.trash(keys), Delete: () => actions.trash(keys), Backspace: () => actions.trash(keys), u: () => actions.setRead(keys, unread),
      s: () => { for (const each of keys) actions.toggleStar(each, row?.facts.starred ?? false) },
      v: () => {
        const at = document.querySelector<HTMLElement>('.strip.is-tools [aria-label="Change category"], .selection-bar [aria-label="Change category"]'), box = document.querySelector(".mail-row.is-cursor")?.getBoundingClientRect()
        openMenu(at ?? { x: (box?.left ?? 0) + 60, y: box?.bottom ?? 120 }, "Change category", categoryEntries((row?.facts.category as Category | null | undefined) ?? null, (to) => actions.file(keys, to)))
      },
      ...(keys.length === 1 ? { r: () => actions.startDraft("Reply", { row }), a: () => actions.startDraft("ReplyAll", { row }), f: () => actions.startDraft("Forward", { row }), d: () => actions.startDraft("Reply", { row, ai: true }) } : {}),
    } : {}),
    ...Object.fromEntries(CATEGORIES.map((name, i) => [String(i + 1), isInboxScope(state) && !reading ? () => actions.selectTab(name.toLowerCase()) : undefined])),
  }
}

window.addEventListener("keydown", (ev) => {
  if (!signedIn() || ev.isComposing || menuOpen()) return
  const mod = ev.metaKey || ev.ctrlKey, key = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key, done = () => ev.preventDefault()

  if (mod && !ev.altKey && !ev.shiftKey && key === "k") {
    done()
    return state.paletteOpen ? actions.closePalette() : actions.openPalette()
  }
  if (mod && !ev.altKey && !ev.shiftKey && key === ",") {
    done()
    return state.settingsOpen ? actions.closeSettings() : actions.openSettings()
  }
  if (mod && ev.shiftKey && !ev.altKey && key === "a" && !state.settingsOpen && !state.paletteOpen && !isTypingTarget(ev.target)) {
    done()
    return actions.openAddAccount()
  }
  if (key === "Escape") {
    const steps: Array<[boolean, () => void]> = [[state.paletteOpen, actions.closePalette], [!!state.settingsOpen, actions.closeSettings], [state.foldersOpen, actions.closeFolders],
      [state.composers.some((c) => c.size === "large"), () => compose.resize(state.composers.find((c) => c.size === "large")!, "normal")], [state.selected.size > 0, actions.clearSelection],
      [state.screen === "reader", actions.backFromReader], [state.searchQuery !== null, actions.exitSearch], [state.cursorKey !== null, () => actions.setCursor(null)]]
    const step = steps.find(([open]) => open)
    if (!step) return
    done()
    return step[1]()
  }

  // While someone types, this takes back their typing instead.
  if (mod && !ev.shiftKey && !ev.altKey && key === "z" && !isTypingTarget(ev.target)) {
    if (undoLatest()) done()
    return
  }

  // One letter is a command only while nobody types and nothing covers the list.
  if (state.paletteOpen || state.settingsOpen || state.foldersOpen || isTypingTarget(ev.target) || mod || ev.altKey) return
  const command = letters()[key]
  if (!command) return
  done()
  command()
})

// Text that was selected in a silent email before the last press there
let picked = ""
let pressed = false

/** Brings the keyboard back from an email whose frame can’t pass keys on. New selected text keeps it there, so it can be copied. */
function reclaimKeys(): void {
  const frame = document.activeElement
  if (!(frame instanceof HTMLIFrameElement) || !("silent" in frame.dataset)) return
  const text = String(frame.contentWindow?.getSelection() ?? "")
  if (frame.matches(":active")) pressed = true
  else if (!text || (pressed && text === picked)) {
    picked = ""
    pressed = false
    frame.blur()
    return window.focus()
  } else {
    picked = text
    pressed = false
  }
  window.setTimeout(reclaimKeys, 120)
}
window.addEventListener("blur", () => window.setTimeout(reclaimKeys))

function openCursor(): void {
  const row = cursorThread()
  if (row) return actions.openThread(row)
  const draft = state.draftRows.find((other) => draftCursorId(other.id) === state.cursorKey)
  if (draft) actions.openDraftRow(draft)
}

/** An address in an email starts a message here, not in some other mail app. */
function writeTo(link: string): void {
  const [people, query = ""] = link.replace(/^mailto:/i, "").split("?"), fields = new Map<string, string>()
  // A plus sign is a plus sign in these links, never a space.
  for (const [name, value] of new URLSearchParams(query.replace(/\+/g, "%2B"))) fields.set(name.toLowerCase(), value)
  const to = new URLSearchParams("to=" + people.replace(/[+&]/g, encodeURIComponent)).get("to")
  actions.startDraft("New", { to: [to, fields.get("to")].filter(Boolean).join(","), cc: fields.get("cc"), subject: fields.get("subject"), body: fields.get("body")?.replace(/\r\n?/g, "\n") })
}
document.addEventListener("click", (ev) => {
  const link = (ev.target as Element).closest('a[href^="mailto:"]')
  if (!link || !signedIn()) return
  ev.preventDefault()
  writeTo(link.getAttribute("href")!)
})
document.addEventListener("mail-link", (ev) => {
  ev.preventDefault()
  writeTo((ev as CustomEvent<string>).detail)
})

// The Mac app

const resize = (step: number) => actions.setTextSize(TEXT_SIZES[Math.max(0, Math.min(TEXT_SIZES.length - 1, TEXT_SIZES.indexOf(state.prefs.textSize) + step))])
const menus: Record<string, () => void> = {
  settings: () => actions.openSettings(), tracked: () => actions.openSettings("tracked"), check: () => void actions.checkNow(),
  inbox: () => actions.openScope("@inboxes"), starred: () => actions.openScope("@starred"), drafts: () => actions.openScope("@drafts"),
  bigger: () => resize(1), smaller: () => resize(-1), normal: () => actions.setTextSize(100),
}

connectMacApp({
  run(command) {
    if (!signedIn()) return
    closeMenu()
    for (const close of [actions.closePalette, actions.closeSettings, actions.closeFolders]) close()
    const act = menus[command] ?? letters()[command]
    if (act) act()
    else showToast("Select a message first")
  },
  write(link) {
    if (signedIn()) writeTo(link)
  },
  async finish() {
    if (!signedIn()) return true
    for (const c of [...state.composers]) if (!c.uploads.length) compose.close(c)
    commitHeld()
    await settled()
    return !state.composers.length && !compose.unsaved()
  },
  resting: () => !state.composers.length && !state.selected.size && !state.paletteOpen && !state.settingsOpen && state.screen !== "reader" && !holding(),
})

// Starting up and going away

async function openMailbox(): Promise<void> {
  Object.assign(state, { screen: "loading", loginBusy: false, loginError: "" })
  render()
  try {
    state.info = await fetchInfo()
  } catch (err) {
    if (err instanceof AuthError) {
      if (outlookCallback) enterLogin("Sign in, then retry the Outlook connection.")
      outlookCallback = null
    } else {
      state.loginError = err instanceof Error && !(err instanceof TypeError) ? err.message : "Couldn’t reach Pigeon. Check your connection."
      render()
    }
    return
  }
  const ready = await completeOutlookCallback()
  outlookCallback = null
  if (!ready) return
  state.screen = "list"
  state.loadingList = true
  render()
  socket?.close()
  socket = connectSocket({
    onRefresh: scheduleRefresh,
    onStatus: (offline) => {
      if (state.offline === offline) return
      state.offline = offline
      render()
    },
    onUnauthorized: () => enterLogin(""),
  })
  try {
    await Promise.all([loadDirectory(), loadView(), loadDraftRows()])
  } catch (err) {
    if (err instanceof AuthError) return
    state.listError = "Check your connection and try again."
    state.loadingList = false
  }
  if (signedIn()) render()
}

async function completeOutlookCallback(): Promise<boolean> {
  if (!outlookCallback) return true
  if (outlookCallback.error) showToast("Outlook wasn’t connected")
  else if (!outlookCallback.code || !outlookCallback.state) showToast("Couldn’t connect Outlook. Try again.", "bad")
  else try {
    await finishOutlookConnection(outlookCallback.code, outlookCallback.state)
    showToast("Outlook connected")
  } catch (err) {
    if (err instanceof AuthError) {
      enterLogin("Sign in, then retry the Outlook connection.")
      return false
    }
    showToast(err instanceof Error ? err.message : "Couldn’t connect Outlook. Try again.", "bad")
  }
  return true
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") return scheduleRefresh()
  // Someone may not come back to this tab.
  for (const c of state.composers) if (c.dirty) void compose.save(c)
})

// Whatever still waited for Undo happens now, and what was typed a moment ago is saved.
window.addEventListener("pagehide", () => {
  commitHeld(true)
  compose.flush()
})
window.addEventListener("beforeunload", (ev) => {
  if (compose.unsaved()) ev.preventDefault()
})
window.addEventListener("online", () => {
  if (state.screen === "loading" && state.loginError) void openMailbox()
  else if (signedIn()) scheduleRefresh()
})
let narrow = window.innerWidth
window.addEventListener("resize", () => {
  // Only the two widths where the page is built differently
  const crossed = [680, 1000].some((edge) => (narrow <= edge) !== (window.innerWidth <= edge))
  narrow = window.innerWidth
  if (crossed && signedIn()) render()
})
// The part of the page above the keyboard of a phone
window.visualViewport?.addEventListener("resize", () => document.documentElement.style.setProperty("--view", `${Math.round(window.visualViewport!.height)}px`))

if (authRoute) enterLogin(authRoute.valid ? "" : "This passkey link is invalid or has expired. Ask Pigeon for a new link.")
else void openMailbox()
