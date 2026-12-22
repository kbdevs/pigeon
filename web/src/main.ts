import "./styles/tokens.css"
import "./styles/app.css"
import "./styles/overlays.css"
import "./styles/skins.css"

import type { Actions } from "./actions"
import {
  AuthError,
  CommandFault,
  type SocketHandle,
  addAccount as postAccount,
  authenticationOptions,
  cmd,
  connectSocket,
  finishOutlookConnection,
  fetchInfo,
  logout,
  registrationOptions,
  startOutlookConnection,
  setUnauthorizedHandler,
  verifyAuthentication,
  verifyRegistration,
  vaultProof,
} from "./api"
import { startAuthentication, startRegistration, type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser"
import { clear, el, patch } from "./dom"
import { formatFault, isAccountGoogle, isAccountPigeon, isStaleFault } from "./format"
import { parseRecipientInput } from "./sanitize"
import { getSkin, isUiKind } from "./skins"
import { unreadSummary } from "./skins/shared"
import { DEFAULT_PREFS, applyPrefs, loadPrefs, savePrefs } from "./theme"
import type {
  AppState,
  AttachmentData,
  ComposeState,
  ConvKey,
  DirectoryData,
  DraftData,
  DraftMode,
  DraftRowData,
  MessageAttachment,
  PaletteMode,
  ReaderWithBodiesData,
  RichBodyData,
  SearchHit,
  SearchPageData,
  SubmissionData,
  ThreadRow,
  ToastState,
  ViewData,
  ViewRow,
} from "./types"
import { renderBand } from "./views/band"
import { canPickFrom } from "./views/compose"
import { renderFolders } from "./views/folders"
import { draftCursorId, isDraftsScope, threadCursorId } from "./views/list"
import { renderLogin } from "./views/login"
import { renderPalette, renderPaletteList } from "./views/palette"
import { clearAccountForm, clearHistoryPolling, renderSettings } from "./views/settings"

const PAGE_LIMIT = 40

const specialHash = window.location.hash.match(/^#(native|enroll)=(.*)$/)
const outlookHash = !specialHash && window.location.hash ? new URLSearchParams(window.location.hash.slice(1)) : null
let outlookCallback = outlookHash && (outlookHash.has("code") || outlookHash.has("error"))
  ? { code: outlookHash.get("code"), state: outlookHash.get("state"), error: outlookHash.has("error") }
  : null
let authRoute = specialHash
  ? { kind: specialHash[1] as "native" | "enroll", value: specialHash[2], valid: /^[A-Za-z0-9_-]{43}$/.test(specialHash[2]) }
  : null
if (specialHash) history.replaceState(null, "", `${location.pathname}${location.search}`)
else if (outlookCallback) history.replaceState(null, "", `${location.pathname}${location.search}`)

const state: AppState = {
  screen: "loading",
  info: null,
  prefs: (() => {
    const prefs = loadPrefs()
    const ui = new URLSearchParams(window.location.search).get("ui")
    return isUiKind(ui) ? { ...prefs, layout: ui } : prefs
  })(),
  dir: null,
  revision: 0,
  offline: false,
  checking: false,
  scope: "@inboxes",
  tab: null,
  epoch: 1,
  view: null,
  rows: [],
  draftRows: [],
  nextCursor: null,
  loadingList: false,
  loadingMore: false,
  listError: "",
  cursorKey: null,
  searchQuery: null,
  searchHits: [],
  searchTotal: 0,
  searchNext: null,
  reader: null,
  compose: null,
  palette: { kind: "closed" },
  paletteQuery: "",
  paletteIndex: 0,
  foldersOpen: false,
  settingsOpen: false,
  undoStack: [],
  toast: null,
  loginError: "",
  loginNotice: "",
  loginBusy: false,
  nativeCallback: "",
}

applyPrefs(state.prefs)

const root = document.getElementById("app")!
let shellEl = root.appendChild(el("div", { class: "shell" }))
let overlayShown = ""
let toastShown: ToastState | null = null
// Where the list was when an email or a draft covered it, for the way back
let listPlace: { key: string | undefined; top: number } | null = null
const overlaySlot = el("div", { id: "overlay-slot" })
const toastSlot = el("div", { id: "toast-slot", "aria-live": "polite" })
document.body.appendChild(overlaySlot)
document.body.appendChild(toastSlot)

let socket: SocketHandle | null = null
let toastTimer: number | null = null
let toastSeq = 0
let autosaveTimer: number | null = null
let refreshTimer: number | null = null
let refreshing = false
let readerSeq = 0
// The mailbox revisions that the list and the search results come from. Nothing has to load while they are current.
let rowsRevision = -1
let hitsRevision = -1

function wireScope(scope: string): unknown {
  if (scope === "@inboxes") return "Inboxes"
  if (scope === "@starred") return "Starred"
  return { Mailbox: scope }
}

function triageScope(): string {
  if (state.searchQuery !== null) return "@live"
  return state.scope
}

function listCursorIds(): string[] {
  if (state.searchQuery !== null) {
    return state.searchHits.map((h) => threadCursorId(h.row.key))
  }
  if (isDraftsScope(state)) {
    const scopeAccount = state.dir?.boxes.find((b) => b.id === state.scope)?.account ?? ""
    const ids = state.draftRows
      .filter((d) => !scopeAccount || d.account === scopeAccount)
      .map((d) => draftCursorId(d.id))
    for (const r of state.rows) {
      if ("Thread" in r) ids.push(threadCursorId(r.Thread.key))
    }
    return ids
  }
  const ids: string[] = []
  for (const r of state.rows) {
    if ("Thread" in r) ids.push(threadCursorId(r.Thread.key))
  }
  return ids
}

function visibleThreads(): ThreadRow[] {
  if (state.searchQuery !== null) return state.searchHits.map((h) => h.row)
  const out: ThreadRow[] = []
  for (const r of state.rows) {
    if ("Thread" in r) out.push(r.Thread)
  }
  return out
}

function findThreadByCursor(cursor: string | null): ThreadRow | null {
  if (!cursor || cursor.startsWith("draft:")) return null
  return visibleThreads().find((t) => threadCursorId(t.key) === cursor) ?? null
}

function defaultAccountId(): string {
  if (!state.dir || state.dir.accounts.length === 0) return ""
  const box = state.dir.boxes.find((b) => b.id === state.scope)
  if (box?.account) return box.account
  const senders = state.dir.accounts.filter((a) => a.rights.can_send)
  return (senders.find((a) => a.in_inbox !== false) ?? senders[0] ?? state.dir.accounts[0]).info.id
}

function backLabelForCurrentList(): string {
  if (state.searchQuery !== null) return "Search"
  if (state.scope === "@inboxes") {
    const tabId = state.tab ?? state.view?.active_tab ?? "primary"
    const tab = state.view?.tabs?.find((t) => t.id === tabId)
    return tab?.name || "Inbox"
  }
  const u = state.dir?.unified.find((b) => b.id === state.scope)
  if (u) return u.name
  const b = state.dir?.boxes.find((x) => x.id === state.scope)
  if (b) {
    if (b.role === "inbox") {
      const a = state.dir?.accounts.find((x) => x.info.id === b.account)
      return a?.info.name || a?.info.address || b.name
    }
    return b.leaf || b.name
  }
  return "Back"
}

function isInboxScope(scope: string): boolean {
  return scope === "@inboxes" || !!state.dir?.boxes.some((box) => box.id === scope && box.role === "inbox")
}

function markOverlay(shell: HTMLElement): void {
  const open = state.palette.kind !== "closed" || !!state.settingsOpen || state.foldersOpen
  shell.classList.toggle("has-overlay", open)
  shell.inert = !!state.settingsOpen
}

// What the open overlay was built from. While this stays the same, a refresh leaves it alone, with whatever someone types there.
function overlayContent(): string {
  const { palette, settingsOpen, foldersOpen, dir, draftRows, scope, prefs } = state
  return JSON.stringify([palette, settingsOpen && [settingsOpen, dir?.accounts, prefs], foldersOpen && [dir, draftRows.length, scope]])
}

function shell(): HTMLElement {
  if (state.screen === "loading") {
    return state.loginError
      ? renderLogin(state, actions, "login", openMailbox)
      : el("div", { class: "shell is-centered" }, el("p", { class: "empty-sub" }, "Connecting…"))
  }
  if (state.screen === "login") return renderLogin(state, actions, authRoute?.kind === "enroll" ? "enroll" : "login")
  return getSkin(state.prefs.layout).renderShell({ state, actions })
}

/** Brings the page in line with the state. Only what differs is repainted, so this is safe to call at any time. */
function render(): void {
  const categoryFocused = document.activeElement?.closest("[data-inbox-tabs]") != null
  const before = root.querySelector<HTMLElement>(".list-scroll")
  const top = before?.scrollTop ?? 0

  const next = shell()
  markOverlay(next)
  shellEl = patch(shellEl, next) as HTMLDivElement

  if (categoryFocused) {
    const selected = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-inbox-tabs] [aria-selected="true"]'))
      .find(tab => tab.offsetWidth > 0)
    if (selected !== document.activeElement) {
      selected?.focus({ preventScroll: true })
      selected?.scrollIntoView({ block: "nearest", inline: "nearest" })
    }
  }

  const list = root.querySelector<HTMLElement>(".list-scroll")
  if (list && list !== before && listPlace && listPlace.key === list.dataset.key) list.scrollTop = listPlace.top
  if (state.screen === "list") listPlace = null
  else if (before) listPlace = { key: before.dataset.key, top }

  refreshOverlay()
  renderToast()
  updateTitle()
}

function updateTitle(): void {
  // Keep private subjects and account details out of the browser history.
  document.title = state.screen === "compose" ? "New message — Pigeon" : "Pigeon"
}

function renderOverlay(): void {
  // Keep the open list and any pending stop request during background mail refreshes.
  if (state.settingsOpen === "tracking" && overlaySlot.querySelector("#tracked-mail")) return
  const place = overlaySlot.querySelector(".settings-body")?.scrollTop ?? 0
  const focused = overlaySlot.contains(document.activeElement) ? document.activeElement?.id : ""
  clear(overlaySlot)
  if (state.palette.kind !== "closed") {
    overlaySlot.appendChild(renderPalette(state, actions))
  } else if (state.settingsOpen) {
    overlaySlot.appendChild(renderSettings(state, actions))
  } else if (state.foldersOpen) {
    overlaySlot.appendChild(renderFolders(state, actions))
  }
  // A background refresh must not move someone who is halfway down Settings.
  const body = overlaySlot.querySelector(".settings-body")
  if (body && place) body.scrollTop = place
  if (focused) document.getElementById(focused)?.focus({ preventScroll: true })
  overlayShown = overlayContent()
  markOverlay(shellEl)
}

function refreshOverlay(): void {
  if (overlayContent() !== overlayShown) return renderOverlay()
  // Commands depend on what is on the page behind them. The text in the search field and the chosen row stay.
  const list = document.getElementById("palette-list")
  if (!list) return
  const next = list.cloneNode(false) as HTMLElement
  renderPaletteList(next, state, actions)
  patch(list, next)
}

function renderToast(): void {
  const t = state.toast
  if (t === toastShown) return
  toastShown = t
  clear(toastSlot)
  if (!t) return
  toastSlot.appendChild(
    el(
      "div",
      { class: `toast is-${t.tone}`, role: t.tone === "bad" ? "alert" : "status" },
      el("span", { class: "toast-text" }, t.text),
      t.actionLabel && t.onAction
        ? el(
            "button",
            {
              class: "toast-action",
              type: "button",
              onClick: () => {
                const fn = t.onAction
                dismissToast()
                fn?.()
              },
            },
            t.actionLabel,
          )
        : null,
    ),
  )
}

function showToast(
  text: string,
  tone: "quiet" | "warn" | "bad" = "quiet",
  durationMs = 4000,
  action?: { label: string; run: () => void },
): void {
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  const id = ++toastSeq
  state.toast = {
    id,
    text,
    tone,
    actionLabel: action?.label,
    onAction: action?.run,
  }
  renderToast()
  toastTimer = window.setTimeout(() => {
    if (state.toast?.id === id) dismissToast()
  }, durationMs)
}

function dismissToast(): void {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer)
    toastTimer = null
  }
  state.toast = null
  renderToast()
}

function applyCursorDom(scrollIntoView: boolean): void {
  const prev = root.querySelector<HTMLElement>(".mail-row.is-cursor")
  if (prev) {
    if (prev.dataset.key === state.cursorKey) {
      if (scrollIntoView) prev.scrollIntoView({ block: "nearest" })
      return
    }
    prev.classList.remove("is-cursor")
    prev.setAttribute("aria-selected", "false")
  }
  if (!state.cursorKey) return
  const rows = root.querySelectorAll<HTMLElement>(".mail-row")
  for (const row of rows) {
    if (row.dataset.key === state.cursorKey) {
      row.classList.add("is-cursor")
      row.setAttribute("aria-selected", "true")
      if (scrollIntoView) row.scrollIntoView({ block: "nearest" })
      break
    }
  }
}

function updateBandOnly(): void {
  if (state.screen === "login" || state.screen === "loading") return
  if (state.prefs.layout === "zen") {
    const old = shellEl.querySelector(".band")
    if (old) old.replaceWith(renderBand(state, actions))
    return
  }
  const compact = window.innerWidth < (state.prefs.layout === "classic" ? 1120 : 680)
  const text = unreadSummary(state, compact)
  for (const node of shellEl.querySelectorAll<HTMLElement>("[data-status-summary]")) {
    node.textContent = text
  }
}

function updateComposeStatus(): void {
  const c = state.compose
  const node = document.getElementById("compose-status")
  if (!c || !node) return
  const error = document.getElementById("compose-error")
  if (error) {
    error.hidden = !c.error
    error.textContent = c.error
  }
  const tracking = document.getElementById("tracking-note")
  if (tracking) tracking.hidden = !c.trackOpens
  node.textContent = c.sending
    ? "Sending…"
    : c.saving
      ? "Saving…"
      : c.dirty
        ? "Unsaved"
        : c.status || "Saved"
}

function handleError(err: unknown, fallback?: string): void {
  if (err instanceof AuthError) return
  if (err instanceof CommandFault) {
    showToast(formatFault(err.fault), "bad", 5000)
    return
  }
  showToast(fallback || formatFault(err), "bad", 5000)
}

function authErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && (err.name === "NotAllowedError" || err.name === "AbortError")) {
    return "Passkey request canceled. Try again when you’re ready."
  }
  return err instanceof Error && err.message ? err.message : fallback
}

function enterLogin(error = ""): void {
  clearHistoryPolling()
  state.epoch += 1
  readerSeq += 1
  rowsRevision = -1
  hitsRevision = -1
  underway.clear()
  listPlace = null
  state.info = null
  state.undoStack = []
  state.toast = null
  state.cursorKey = null
  state.nextCursor = null
  state.loadingMore = false
  state.revision = 0
  state.scope = "@inboxes"
  state.tab = null
  state.offline = false
  if (refreshTimer !== null) {
    window.clearTimeout(refreshTimer)
    refreshTimer = null
  }
  if (socket) {
    socket.close()
    socket = null
  }
  if (autosaveTimer !== null) {
    window.clearTimeout(autosaveTimer)
    autosaveTimer = null
  }
  state.screen = "login"
  state.dir = null
  state.view = null
  state.rows = []
  state.draftRows = []
  state.searchQuery = null
  state.searchHits = []
  state.searchNext = null
  state.reader = null
  state.compose = null
  state.palette = { kind: "closed" }
  clearAccountForm()
  state.settingsOpen = false
  state.foldersOpen = false
  state.loginError = error
  state.loginNotice = ""
  state.loginBusy = false
  state.nativeCallback = ""
  render()
}

setUnauthorizedHandler(() => enterLogin(""))

async function loadDirectory(): Promise<DirectoryData | null> {
  const session = state.info
  try {
    const ans = await cmd<{ Directory: DirectoryData }>("Directory")
    if (session && session === state.info && ans?.Directory) {
      state.dir = ans.Directory
      if (ans.Directory.revision > state.revision) state.revision = ans.Directory.revision
      return ans.Directory
    }
  } catch (err) {
    if (err instanceof AuthError) return null
    throw err
  }
  return null
}

async function loadDraftRows(): Promise<void> {
  const session = state.info
  try {
    const ans = await cmd<{ DraftRows: DraftRowData[] }>({
      DraftRows: { account: null, limit: 200 },
    })
    if (session && session === state.info) state.draftRows = ans?.DraftRows ?? []
  } catch {
    // Non-fatal
  }
}

type MailAction = "Archive" | "Trash" | { Read: boolean } | { Star: boolean }

// What someone just did to a message, and when the server had done it too. An answer from before that still shows the old state.
const underway = new Set<{ key: ConvKey; action: MailAction; done: number }>()

function keepUnderway(asked: number): void {
  for (const entry of underway) {
    const { key, action, done } = entry
    if (done <= asked) underway.delete(entry)
    else if (action === "Archive" || action === "Trash") removeThreadLocally(key)
    else patchThreadLocally(key, "Read" in action ? { unread: !action.Read } : { starred: action.Star })
  }
}

// A refresh asks for as many whole pages as the list has now, so new mail never pushes the oldest off its end.
function sameLength(rows: unknown[]): number {
  return Math.max(1, Math.ceil(rows.length / PAGE_LIMIT)) * PAGE_LIMIT
}

function listOnScreen(): boolean {
  return state.screen === "list" || (state.screen === "reader" && getSkin(state.prefs.layout).hasSplitPane)
}

/** Adds a page below what is there. Mail that moved between two requests must not show up twice. */
function joinRows(rows: ViewRow[], page: ViewRow[]): ViewRow[] {
  const id = (row: ViewRow) => ("Heading" in row ? row.Heading.key : threadCursorId(row.Thread.key))
  const seen = new Set(rows.map(id))
  return [...rows, ...page.filter((row) => !seen.has(id(row)))]
}

// One answer holds 100 rows at most, so a long list takes several.
async function fetchView(epoch: number, from: string | null, count: number): Promise<ViewData> {
  const ask = async (after: string | null, limit: number) => (await cmd<{ View: ViewData }>({
    View: {
      preset: getSkin(state.prefs.layout).preset,
      route: {
        scope: wireScope(state.scope),
        stack: null,
        all: false,
        tab: isInboxScope(state.scope) ? state.tab : null,
        more: false,
        open: [],
      },
      epoch,
      after,
      limit: Math.min(limit, 100),
      at_revision: null,
    },
  })).View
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
  const { more = false, quiet = false } = opts
  const epoch = ++state.epoch, asked = performance.now()
  if (more) state.loadingMore = true
  else if (!quiet) state.loadingList = true
  state.listError = ""
  if (!quiet) render()

  try {
    const [v] = await Promise.all([
      more ? fetchView(epoch, state.nextCursor, PAGE_LIMIT) : fetchView(epoch, null, quiet ? sameLength(state.rows) : PAGE_LIMIT),
      isDraftsScope(state) && !more ? loadDraftRows() : Promise.resolve(),
    ])
    if (epoch !== state.epoch) return
    state.view = v
    if (v.revision >= state.revision) state.revision = v.revision
    if (isInboxScope(state.scope) && !v.tabs.some((tab) => tab.id === state.tab)) {
      state.tab = v.active_tab
    }
    state.nextCursor = v.next ?? null
    state.rows = more ? joinRows(state.rows, v.rows) : v.rows
    if (!more) rowsRevision = v.revision
    // The rows above this page are older than it.
    else if (rowsRevision !== v.revision) scheduleRefresh()
    keepUnderway(asked)
    state.loadingList = false
    state.loadingMore = false
    if (listOnScreen() && state.searchQuery === null) render()
  } catch (err) {
    loadFailed(err, epoch, { more, quiet })
  }
}

async function fetchSearch(epoch: number, text: string, from: string | null, count: number): Promise<SearchPageData> {
  const ask = async (after: string | null, limit: number) => (await cmd<{ SearchPage: SearchPageData }>({
    SearchMail: { text, scope: "@live", limit: Math.min(limit, 100), after },
  })).SearchPage
  const found = await ask(from, count)
  while (found.more && found.hits.length < count && epoch === state.epoch) {
    const page = await ask(found.next, count - found.hits.length)
    found.hits = joinHits(found.hits, page.hits)
    found.next = page.next
    found.more = page.more
  }
  return found
}

function joinHits(hits: SearchHit[], page: SearchHit[]): SearchHit[] {
  const seen = new Set(hits.map((hit) => threadCursorId(hit.row.key)))
  return [...hits, ...page.filter((hit) => !seen.has(threadCursorId(hit.row.key)))]
}

async function loadSearch(query: string, opts: { more?: boolean; quiet?: boolean } = {}): Promise<void> {
  const { more = false, quiet = false } = opts
  const epoch = ++state.epoch, asked = performance.now()
  if (more) state.loadingMore = true
  else if (!quiet) {
    state.loadingList = true
    state.searchHits = []
    state.searchTotal = 0
    state.searchNext = null
    state.cursorKey = null
  }
  state.listError = ""
  if (!quiet) render()

  try {
    const p = more ? await fetchSearch(epoch, query, state.searchNext, PAGE_LIMIT)
      : await fetchSearch(epoch, query, null, sameLength(state.searchHits))
    if (epoch !== state.epoch) return
    if (p.revision >= state.revision) state.revision = p.revision
    state.searchHits = more ? joinHits(state.searchHits, p.hits) : p.hits
    state.searchTotal = p.total
    state.searchNext = p.more ? p.next : null
    if (!more) hitsRevision = p.revision
    else if (hitsRevision !== p.revision) scheduleRefresh()
    keepUnderway(asked)
    state.loadingList = false
    state.loadingMore = false
    if (listOnScreen()) render()
  } catch (err) {
    loadFailed(err, epoch, { more, quiet })
  }
}

function loadFailed(err: unknown, epoch: number, { more, quiet }: { more: boolean; quiet: boolean }): void {
  if (epoch !== state.epoch || err instanceof AuthError) return
  // A refresh that fails leaves the list as it is. The next one tries again.
  if (more) handleError(err, "Couldn't load more mail.")
  else if (!quiet || state.loadingList) state.listError = err instanceof CommandFault ? formatFault(err.fault) : formatFault(err)
  state.loadingList = false
  state.loadingMore = false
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
    if (state.screen === "login" || state.screen === "loading") return
    // One at a time, and never in the middle of something someone asked for.
    if (refreshing || state.loadingList || state.loadingMore) return scheduleRefresh()
    refreshing = true
    try {
      await refresh()
    } catch {
      // The next notice tries again.
    } finally {
      refreshing = false
    }
  }, 300)
}

async function refresh(): Promise<void> {
  const dir = await loadDirectory()
  if (!dir) return
  // The server also sends a notice when it only wants this page to call again. Then nothing here is out of date.
  const current = dir.revision === (state.searchQuery !== null ? hitsRevision : rowsRevision)
  if (!current) await reloadList()
  if (state.screen === "reader" && state.reader && !state.reader.loading && state.reader.page?.revision !== dir.revision) {
    await refreshReader(state.reader.key)
  }
  // Counts, and labels that depend on the time
  if (state.view) state.view.clock.now_ms = Date.now()
  if (state.screen === "compose") refreshOverlay()
  else if (!current || listOnScreen()) render()
}

async function openConversation(key: ConvKey): Promise<void> {
  const threads = visibleThreads()
  const idx = threads.findIndex((t) => t.key.account === key.account && t.key.id === key.id)
  const total = state.searchQuery !== null ? state.searchTotal : (state.view?.count.total ?? threads.length)
  const seq = ++readerSeq

  state.screen = "reader"
  state.foldersOpen = false
  state.reader = {
    key,
    index: idx >= 0 ? idx + 1 : 0,
    total,
    backLabel: backLabelForCurrentList(),
    loading: true,
    loadingEarlier: false,
    error: "",
    page: null,
    bodies: new Map(),
    loadingBodies: new Set(),
    expanded: new Set(),
    copiedCode: null,
    showQuoted: new Set(),
    imagesAllowed: new Set(),
    downloading: new Set(),
  }
  render()

  try {
    const ans = await cmd<{ ReaderWithBodies: ReaderWithBodiesData }>({
      ReaderWithBodies: { key, after: null, bodies: null },
    })
    if (seq !== readerSeq || !state.reader) return
    const { page, bodies } = ans.ReaderWithBodies
    if (page.revision >= state.revision) state.revision = page.revision
    state.reader.page = page
    state.reader.loading = false
    for (const [mid, rich] of bodies || []) {
      if (rich?.html) state.reader.bodies.set(mid, rich.html)
    }
    const msgs = page.messages
    let hadUnread = false
    for (const m of msgs) {
      if (m.header.unread) {
        hadUnread = true
        state.reader.expanded.add(m.header.id)
      }
    }
    if (msgs.length > 0) {
      state.reader.expanded.add(msgs[msgs.length - 1].header.id)
    }
    if (hadUnread) {
      patchThreadLocally(key, { unread: false })
      void submitMailAction(key, { Read: true }, { opened: true, silent: true })
    }
    render()

    // Ensure HTML/hydrated content for expanded messages
    for (const m of msgs) {
      if (state.reader.expanded.has(m.header.id)) {
        void ensureMessageBody(key, m.header.id)
      }
    }
  } catch (err) {
    if (seq !== readerSeq || err instanceof AuthError || !state.reader) return
    state.reader.loading = false
    state.reader.error = err instanceof CommandFault ? formatFault(err.fault) : formatFault(err)
    render()
  }
}

async function refreshReader(key: ConvKey): Promise<void> {
  if (!state.reader || state.reader.key.account !== key.account || state.reader.key.id !== key.id) return
  try {
    const ans = await cmd<{ ReaderWithBodies: ReaderWithBodiesData }>({
      ReaderWithBodies: { key, after: null, bodies: null },
    })
    if (!state.reader || state.reader.key.account !== key.account || state.reader.key.id !== key.id) return
    const { page, bodies } = ans.ReaderWithBodies
    if (page.revision >= state.revision) state.revision = page.revision
    state.reader.page = page
    for (const [mid, rich] of bodies || []) {
      if (rich?.html) state.reader.bodies.set(mid, rich.html)
    }
    if (page.messages.length > 0) {
      state.reader.expanded.add(page.messages[page.messages.length - 1].header.id)
    }
    render()
  } catch {
    // Ignore background reader refresh error
  }
}

async function ensureMessageBody(key: ConvKey, messageId: string): Promise<void> {
  const r = state.reader
  if (!r?.page) return
  const msg = r.page.messages.find((m) => m.header.id === messageId)
  if (!msg) return
  const hasHtml =
    msg.header.mime === "text/html" ||
    msg.header.parts.some((p) => p.mime.toLowerCase() === "text/html")

  if (msg.content !== "Loaded" && msg.header.fetchable && !r.loadingBodies.has(messageId)) {
    r.loadingBodies.add(messageId)
    try {
      await cmd({ Hydrate: { key, message: messageId } })
      await refreshReader(key)
    } catch {
      // ignore
    } finally {
      state.reader?.loadingBodies.delete(messageId)
    }
    return
  }

  if (hasHtml && !r.bodies.has(messageId) && !r.loadingBodies.has(messageId)) {
    r.loadingBodies.add(messageId)
    try {
      const ans = await cmd<{ RichBody: RichBodyData }>({
        RichBody: { key, message: messageId },
      })
      if (state.reader && state.reader.key.id === key.id && ans?.RichBody?.html) {
        state.reader.bodies.set(messageId, ans.RichBody.html)
        render()
      }
    } catch {
      // Fall back to plain text
    } finally {
      state.reader?.loadingBodies.delete(messageId)
    }
  }
}

function removeThreadLocally(key: ConvKey): void {
  const id = threadCursorId(key)
  const priorIds = listCursorIds()
  const priorIdx = state.cursorKey === id ? priorIds.indexOf(id) : -1
  let removedUnread = false
  let removedFromView = false

  state.rows = state.rows.filter((r) => {
    if ("Thread" in r && threadCursorId(r.Thread.key) === id) {
      removedFromView = true
      if (r.Thread.facts.unread) removedUnread = true
      return false
    }
    return true
  })
  // Prune orphaned day headings
  const pruned = []
  for (let i = 0; i < state.rows.length; i++) {
    const cur = state.rows[i]
    if ("Heading" in cur) {
      const next = state.rows[i + 1]
      if (!next || "Heading" in next) continue
    }
    pruned.push(cur)
  }
  state.rows = pruned

  const prevHits = state.searchHits.length
  state.searchHits = state.searchHits.filter((h) => threadCursorId(h.row.key) !== id)
  if (state.searchHits.length < prevHits) {
    state.searchTotal = Math.max(0, state.searchTotal - 1)
  }

  if (removedFromView && state.view) {
    state.view.count.total = Math.max(0, state.view.count.total - 1)
    if (removedUnread) {
      state.view.count.unread = Math.max(0, state.view.count.unread - 1)
      const activeTabId = state.tab ?? state.view.active_tab
      const tab = state.view.tabs.find((t) => t.id === activeTabId)
      if (tab) tab.unread = Math.max(0, tab.unread - 1)
    }
  }

  if (state.cursorKey === id) {
    const nextIds = listCursorIds()
    if (priorIdx >= 0 && nextIds.length > 0) {
      state.cursorKey = nextIds[Math.min(priorIdx, nextIds.length - 1)]
    } else {
      state.cursorKey = null
    }
  }
}

function patchThreadLocally(key: ConvKey, patch: { unread?: boolean; starred?: boolean }): void {
  const id = threadCursorId(key)
  let unreadDelta = 0
  const apply = (t: ThreadRow) => {
    if (patch.unread !== undefined && t.facts.unread !== patch.unread) {
      unreadDelta = patch.unread ? 1 : -1
      t.facts.unread = patch.unread
    }
    if (patch.starred !== undefined) t.facts.starred = patch.starred
  }
  for (const r of state.rows) {
    if ("Thread" in r && threadCursorId(r.Thread.key) === id) apply(r.Thread)
  }
  for (const h of state.searchHits) {
    if (threadCursorId(h.row.key) === id) apply(h.row)
  }
  if (unreadDelta !== 0 && state.view) {
    state.view.count.unread = Math.max(0, state.view.count.unread + unreadDelta)
    const activeTabId = state.tab ?? state.view.active_tab
    const tab = state.view.tabs.find((t) => t.id === activeTabId)
    if (tab) tab.unread = Math.max(0, tab.unread + unreadDelta)
  }
  if (state.reader?.page && threadCursorId(state.reader.key) === id) {
    for (const m of state.reader.page.messages) {
      if (patch.unread !== undefined) m.header.unread = patch.unread
      if (patch.starred !== undefined) m.header.starred = patch.starred
    }
  }
}

async function submitMailAction(
  key: ConvKey,
  action: MailAction,
  opts: { opened?: boolean; silent?: boolean; toastLabel?: string; retried?: boolean } = {},
): Promise<void> {
  const payload: Record<string, unknown> = {
    key,
    scope: triageScope(),
    revision: state.revision,
    action,
  }
  if (opts.opened) payload.opened = true

  const entry = { key, action, done: Infinity }
  underway.add(entry)
  try {
    const ans = await cmd<{ Action: number } | "NoChange">({ SubmitMail: payload })
    entry.done = performance.now()
    if (ans === "NoChange") return
    if (ans && typeof ans === "object" && typeof ans.Action === "number" && ans.Action > 0) {
      state.revision += 1
      if (!opts.silent) {
        state.undoStack.push({ kind: "mail", op: ans.Action, label: opts.toastLabel || "Done" })
        if (state.undoStack.length > 40) state.undoStack.shift()
        if (opts.toastLabel) {
          showToast(opts.toastLabel, "quiet", 5000, {
            label: "Undo",
            run: () => actions.undoLast(),
          })
        }
      }
      void loadDirectory().then(() => {
        if (state.foldersOpen) renderOverlay()
        if (
          getSkin(state.prefs.layout).hasSidebar &&
          (state.screen === "list" || state.screen === "reader")
        ) {
          render()
        }
      })
    }
  } catch (err) {
    underway.delete(entry)
    if (err instanceof CommandFault && isStaleFault(err.fault) && !opts.retried) {
      await loadDirectory()
      await submitMailAction(key, action, { ...opts, retried: true })
      return
    }
    if (!opts.silent) handleError(err)
    // Re-sync from server on failure
    void reloadList()
  }
}

function scheduleAutosave(): void {
  if (autosaveTimer !== null) window.clearTimeout(autosaveTimer)
  autosaveTimer = window.setTimeout(() => {
    autosaveTimer = null
    if (state.compose && state.compose.dirty && !state.compose.saving && !state.compose.sending) {
      void actions.saveCompose(true)
    }
  }, 1500)
}

function focusComposeInitial(): void {
  const c = state.compose
  if (!c) return
  queueMicrotask(() => {
    if (c.draft.mode === "New" || c.draft.mode === "Forward") {
      root.querySelector<HTMLInputElement>('.compose-input[aria-label="To"]')?.focus()
    } else {
      root.querySelector<HTMLTextAreaElement>(".compose-textarea")?.focus()
    }
  })
}

function openDraftInCompose(draft: DraftData, returnTo: "list" | "reader", restoring = false): void {
  const trackOpens = restoring && draft.fields.track_opens === true
  state.compose = {
    draft,
    toText: (draft.fields.to || []).join(", "),
    ccText: (draft.fields.cc || []).join(", "),
    bccText: (draft.fields.bcc || []).join(", "),
    bccOpen: (draft.fields.bcc || []).length > 0,
    subject: draft.fields.subject || "",
    body: draft.fields.body || "",
    trackOpens,
    from: draft.from || "",
    choseFrom: false,
    dirty: !restoring && draft.fields.track_opens === true,
    saving: null,
    sending: false,
    status: "Saved",
    error: "",
    returnTo,
  }
  state.screen = "compose"
  state.foldersOpen = false
  render()
  focusComposeInitial()
}

function buildSavePayload(c: ComposeState): Record<string, unknown> {
  const d = c.draft
  const fields = {
    request_read_receipt: false,
    track_opens: c.trackOpens,
    to: parseRecipientInput(c.toText),
    cc: parseRecipientInput(c.ccText),
    bcc: parseRecipientInput(c.bccText),
    subject: c.subject,
    body: c.body,
  }
  const payload: Record<string, unknown> = {
    from: c.choseFrom && c.from ? c.from : null,
    id: d.id,
    revision: d.revision,
    fields,
  }
  if (state.dir?.keep_draft_copy) {
    payload.preserve = {
      account: d.account,
      from: c.from || null,
      files: (d.attachments || []).map((a) => a.id),
      quote: d.quote || "",
    }
  }
  return payload
}

async function saveDraft(c: ComposeState, quiet: boolean): Promise<boolean> {
  const session = state.info
  try {
    // Edits made while saving need the revision returned by the previous save.
    do {
      c.dirty = false
      const trackOpens = c.trackOpens
      const ans = await cmd<{ Draft: DraftData } | { SavedCopy: { source: string; draft: DraftData } }>({
        SaveDraft: buildSavePayload(c),
      })
      if (state.info !== session) return false
      const saved = "Draft" in ans ? ans.Draft : ans.SavedCopy?.draft
      if (!saved?.fields) throw new Error("Pigeon couldn’t save the draft. Try again.")
      c.draft = saved
      if ((c.draft.fields.track_opens === true) !== trackOpens) {
        throw new Error("Pigeon couldn’t save the tracking setting. Try again.")
      }
    } while (c.dirty)
    c.status = "Saved"
    if (!quiet && state.compose === c) showToast("Draft saved")
    return true
  } catch (err) {
    c.dirty = true
    c.error = err instanceof CommandFault ? formatFault(err.fault) : formatFault(err)
    if (state.info === session && state.compose !== c) showToast(c.error, "bad", 5000)
    return false
  } finally {
    c.saving = null
    if (state.compose === c) updateComposeStatus()
  }
}

async function resolveTargetForReply(
  mode: DraftMode,
  account?: string,
  parentMsgId?: string,
): Promise<{ account: string; parent: string | null } | null> {
  if (mode === "New") {
    const acct = account || defaultAccountId()
    return acct ? { account: acct, parent: null } : null
  }
  if (account && parentMsgId) return { account, parent: parentMsgId }
  if (state.screen === "reader" && state.reader?.page) {
    const last = state.reader.page.messages[state.reader.page.messages.length - 1]
    if (last) return { account: state.reader.key.account, parent: last.header.id }
  }
  const cursorThread = findThreadByCursor(state.cursorKey)
  if (!cursorThread) {
    showToast("Select a message first.")
    return null
  }
  try {
    const ans = await cmd<{ ReaderWithBodies: ReaderWithBodiesData }>({
      ReaderWithBodies: { key: cursorThread.key, after: null, bodies: null },
    })
    const msgs = ans.ReaderWithBodies.page.messages
    const last = msgs[msgs.length - 1]
    if (!last) return null
    return { account: cursorThread.key.account, parent: last.header.id }
  } catch (err) {
    handleError(err)
    return null
  }
}

const actions: Actions = {
  async login() {
    state.loginBusy = true
    state.loginError = ""
    state.loginNotice = ""
    render()
    try {
      const native = authRoute?.kind === "native" && authRoute.valid ? authRoute.value : undefined
      const options = await authenticationOptions(native)
      options.extensions = {
        ...options.extensions,
        prf: { eval: { first: new TextEncoder().encode("Pigeon mail vault v1") } },
      } as PublicKeyCredentialRequestOptionsJSON["extensions"]
      const response = await startAuthentication({ optionsJSON: options })
      const vault = await vaultProof(response)
      const result = await verifyAuthentication(response, vault)
      if (native) {
        if (!result.code || !/^[A-Za-z0-9_-]{43}$/.test(result.code)) throw new Error("Pigeon did not return a sign-in code.")
        state.nativeCallback = `pigeon-mail://auth?code=${encodeURIComponent(result.code)}`
        state.loginNotice = "Passkey confirmed. Open Pigeon to finish signing in."
        state.loginBusy = false
        render()
        window.location.assign(state.nativeCallback)
        return
      }
      await openMailbox()
    } catch (err) {
      state.loginBusy = false
      state.loginError = authErrorMessage(err, "Sign-in failed.")
      render()
    }
  },

  async enroll() {
    if (authRoute?.kind !== "enroll" || !authRoute.valid || state.loginBusy) return
    state.loginBusy = true
    state.loginError = ""
    state.loginNotice = ""
    render()
    try {
      const options = await registrationOptions(authRoute.value)
      const response = await startRegistration({ optionsJSON: options })
      await verifyRegistration(response)
      authRoute = null
      state.loginBusy = false
      state.loginNotice = "Passkey created. You can now sign in."
      render()
    } catch (err) {
      state.loginBusy = false
      state.loginError = authErrorMessage(err, "Passkey setup failed.") + " Open your passkey setup link and try again."
      render()
    }
  },

  async logout() {
    try {
      await logout()
      enterLogin("")
    } catch {
      showToast("You’re still signed in. Check your connection and try again.", "bad", 6000)
    }
  },

  async addAccount(provider, address, password, alias) {
    await postAccount({ provider, address, password, ...(provider === "icloud" && alias ? { alias } : {}) })
    await Promise.allSettled([loadDirectory(), loadView(), loadDraftRows()])
  },

  async setInInbox(account, shown) {
    const entry = state.dir?.accounts.find((a) => a.info.id === account)
    if (!entry) return
    entry.in_inbox = shown
    try {
      await cmd({ ShowInInbox: { account, shown } })
    } catch (err) {
      if (err instanceof AuthError) return
      showToast("Couldn’t save that. Check your connection and try again.", "bad", 6000)
    }
    await Promise.allSettled([loadDirectory(), loadView({ quiet: true })])
    renderOverlay()
  },

  async connectOutlook() {
    if (state.info?.outlook !== true) return
    try {
      const { url } = await startOutlookConnection()
      const authorize = new URL(url)
      if (
        authorize.protocol !== "https:" ||
        authorize.origin !== "https://login.microsoftonline.com" ||
        authorize.pathname !== "/common/oauth2/v2.0/authorize" ||
        authorize.username || authorize.password || authorize.hash
      ) throw new Error("Pigeon returned an invalid Outlook sign-in address.")
      window.location.assign(authorize.href)
    } catch (err) {
      showToast(err instanceof AuthError ? "Sign in to connect Outlook." : err instanceof Error ? err.message : "Couldn’t start Outlook connection.", "bad", 6000)
    }
  },

  openAddAccount() {
    actions.openSettings()
    window.setTimeout(() => document.querySelector<HTMLInputElement>("#account-form input")?.focus(), 0)
  },

  openScope(scope: string, tab: string | null = null) {
    if (state.screen === "compose" && state.compose) actions.closeCompose()
    state.screen = "list"
    state.scope = scope
    state.tab = scope === "@inboxes" ? tab : null
    state.searchQuery = null
    state.searchHits = []
    state.searchNext = null
    state.rows = []
    rowsRevision = -1
    state.nextCursor = null
    state.cursorKey = null
    state.reader = null
    state.foldersOpen = false
    void loadView()
  },

  selectTab(tabId: string) {
    const wasInboxScope = isInboxScope(state.scope)
    if (!wasInboxScope) state.scope = "@inboxes"
    if (wasInboxScope && state.tab === tabId && state.searchQuery === null) {
      if (state.screen === "list") return
      if (state.screen === "compose" && state.compose) actions.closeCompose()
      state.screen = "list"
      state.reader = null
      render()
      return
    }
    if (state.screen === "compose" && state.compose) actions.closeCompose()
    state.screen = "list"
    state.reader = null
    state.tab = tabId
    state.searchQuery = null
    state.rows = []
    rowsRevision = -1
    state.nextCursor = null
    state.cursorKey = null
    void loadView()
  },

  toggleFolders() {
    state.foldersOpen = !state.foldersOpen
    if (state.foldersOpen) {
      state.palette = { kind: "closed" }
      clearAccountForm()
      state.settingsOpen = false
    }
    renderOverlay()
  },

  closeFolders() {
    if (!state.foldersOpen) return
    state.foldersOpen = false
    renderOverlay()
  },

  openSettings(section = "settings") {
    state.settingsOpen = section
    state.palette = { kind: "closed" }
    state.foldersOpen = false
    renderOverlay()
  },

  closeSettings() {
    if (!state.settingsOpen) return
    clearHistoryPolling()
    clearAccountForm()
    state.settingsOpen = false
    renderOverlay()
  },

  openPalette(mode: PaletteMode = { kind: "commands" }) {
    state.palette = mode
    state.paletteQuery = ""
    state.paletteIndex = 0
    clearAccountForm()
    state.settingsOpen = false
    state.foldersOpen = false
    renderOverlay()
  },

  closePalette() {
    if (state.palette.kind === "closed") return
    state.palette = { kind: "closed" }
    state.paletteQuery = ""
    state.paletteIndex = 0
    renderOverlay()
  },

  setPaletteQuery(q: string) {
    state.paletteQuery = q
    state.paletteIndex = 0
    const listEl = document.getElementById("palette-list")
    if (listEl) renderPaletteList(listEl, state, actions)
  },

  setPaletteIndex(i: number) {
    state.paletteIndex = i
    const listEl = document.getElementById("palette-list")
    if (!listEl) return
    const rows = listEl.querySelectorAll<HTMLElement>(".palette-row")
    rows.forEach((row, idx) => {
      const on = idx === i
      row.classList.toggle("is-active", on)
      row.setAttribute("aria-selected", on ? "true" : "false")
      if (on) row.scrollIntoView({ block: "nearest" })
    })
  },

  setCursor(key: string | null) {
    if (state.cursorKey === key) return
    state.cursorKey = key
    applyCursorDom(false)
  },

  openThread(thread: ThreadRow) {
    if (state.screen === "compose" && state.compose) actions.closeCompose()
    state.cursorKey = threadCursorId(thread.key)
    void openConversation(thread.key)
  },

  async openDraftRow(row: DraftRowData) {
    if (state.screen === "compose" && state.compose) {
      if (state.compose.draft.id === row.id) return
      actions.closeCompose()
    }
    try {
      const ans = await cmd<{ Draft: DraftData }>({ GetDraft: row.id })
      if (ans?.Draft) openDraftInCompose(ans.Draft, "list", true)
    } catch (err) {
      handleError(err, "Couldn't open draft.")
    }
  },

  loadMore() {
    if (state.loadingMore) return
    if (state.searchQuery !== null && state.searchNext) {
      void loadSearch(state.searchQuery, { more: true })
    } else if (state.nextCursor) {
      void loadView({ more: true })
    }
  },

  runSearch(query: string) {
    const q = query.trim()
    if (!q) {
      actions.exitSearch()
      return
    }
    state.screen = "list"
    state.reader = null
    state.searchQuery = q
    state.foldersOpen = false
    void loadSearch(q)
  },

  exitSearch() {
    if (state.searchQuery === null) return
    state.searchQuery = null
    state.searchHits = []
    state.searchNext = null
    state.searchTotal = 0
    state.cursorKey = null
    // The mailbox did not follow along behind the search.
    if (rowsRevision !== state.revision) void loadView({ quiet: rowsRevision >= 0 })
    render()
  },

  async checkNow() {
    if (state.checking) return
    state.checking = true
    updateBandOnly()
    try {
      await cmd({ CheckNow: null })
      const directory = await loadDirectory()
      await reloadList()
      if (!directory) return
      const issue = directory.accounts.find(account => account.trouble)?.trouble
      if (issue) showToast(issue, "warn")
      else showToast("Mail checked")
    } catch (err) {
      handleError(err, "Couldn't check mail.")
    } finally {
      state.checking = false
      updateBandOnly()
    }
  },

  archiveKey(key: ConvKey, leaveReader = false) {
    removeThreadLocally(key)
    if (leaveReader && state.screen === "reader") {
      state.screen = "list"
      state.reader = null
    }
    render()
    void submitMailAction(key, "Archive", { toastLabel: "Marked done" })
  },

  trashKey(key: ConvKey, leaveReader = false) {
    removeThreadLocally(key)
    if (leaveReader && state.screen === "reader") {
      state.screen = "list"
      state.reader = null
    }
    render()
    void submitMailAction(key, "Trash", { toastLabel: "Deleted" })
  },

  toggleStar(key: ConvKey, currentlyStarred: boolean) {
    const next = !currentlyStarred
    patchThreadLocally(key, { starred: next })
    render()
    void submitMailAction(key, { Star: next }, { toastLabel: next ? "Starred" : "Star removed" })
  },

  toggleRead(key: ConvKey, currentlyUnread: boolean) {
    const markRead = currentlyUnread
    patchThreadLocally(key, { unread: !markRead })
    if (!markRead && state.screen === "reader") {
      state.screen = "list"
      state.reader = null
    }
    render()
    void submitMailAction(key, { Read: markRead }, { toastLabel: markRead ? "Marked read" : "Marked unread" })
  },

  async undoLast() {
    const entry = state.undoStack.pop()
    if (!entry) return
    dismissToast()
    try {
      if (entry.kind === "send") {
        await cmd({ UndoSend: entry.op })
        showToast("Send cancelled")
        await loadDraftRows()
      } else {
        await cmd({ UndoMail: entry.op })
        showToast("Undone")
      }
      await loadDirectory()
      await reloadList()
    } catch (err) {
      handleError(err, "Couldn't undo.")
    }
  },

  backFromReader() {
    state.screen = "list"
    state.reader = null
    render()
  },

  toggleMessage(msgId: string) {
    const r = state.reader
    if (!r) return
    if (r.expanded.has(msgId)) {
      r.expanded.delete(msgId)
    } else {
      r.expanded.add(msgId)
      void ensureMessageBody(r.key, msgId)
    }
    render()
  },

  showImages(msgId: string) {
    state.reader?.imagesAllowed.add(msgId)
    render()
  },

  toggleQuoted(msgId: string) {
    const r = state.reader
    if (!r) return
    if (r.showQuoted.has(msgId)) r.showQuoted.delete(msgId)
    else r.showQuoted.add(msgId)
    render()
  },

  async loadEarlierMessages() {
    const r = state.reader
    if (!r?.page?.earlier || r.loadingEarlier) return
    r.loadingEarlier = true
    render()
    try {
      const ans = await cmd<{ ReaderWithBodies: ReaderWithBodiesData }>({
        ReaderWithBodies: { key: r.key, after: r.page.earlier, bodies: null },
      })
      if (!state.reader || state.reader.key.id !== r.key.id || !state.reader.page) return
      const prev = ans.ReaderWithBodies
      const seen = new Set(state.reader.page.messages.map((m) => m.header.id))
      const added = prev.page.messages.filter((m) => !seen.has(m.header.id))
      state.reader.page.messages = [...added, ...state.reader.page.messages]
      state.reader.page.earlier = prev.page.earlier
      for (const [mid, rich] of prev.bodies || []) {
        if (rich?.html) state.reader.bodies.set(mid, rich.html)
      }
      state.reader.loadingEarlier = false
      render()
    } catch (err) {
      if (state.reader) state.reader.loadingEarlier = false
      handleError(err, "Couldn't load earlier messages.")
      render()
    }
  },

  async copyOtp(code: string) {
    try {
      await navigator.clipboard.writeText(code)
      if (state.reader) state.reader.copiedCode = code
      showToast(`Copied ${code}`)
      render()
    } catch {
      showToast("Couldn't copy code.", "warn")
    }
  },

  async downloadAttachment(key: ConvKey, messageId: string, att: MessageAttachment) {
    const r = state.reader
    if (!r) return
    const dlKey = `${messageId}\x1f${att.id}`
    if (r.downloading.has(dlKey)) return
    r.downloading.add(dlKey)
    render()
    try {
      const ans = await cmd<{ Attachment: AttachmentData }>({
        Attachment: { key, message: messageId, part: att.id },
      })
      const a = ans.Attachment
      const bin = atob(a.data || "")
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const blob = new Blob([bytes], { type: a.mime || att.mime || "application/octet-stream" })
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url
      link.download = a.name || att.name || "attachment"
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      window.setTimeout(() => URL.revokeObjectURL(url), 5000)
    } catch (err) {
      handleError(err, "Couldn't download attachment.")
    } finally {
      state.reader?.downloading.delete(dlKey)
      render()
    }
  },

  async startDraft(mode: DraftMode, account?: string, parentMsgId?: string) {
    const target = await resolveTargetForReply(mode, account, parentMsgId)
    if (!target) return
    const returnTo: "list" | "reader" = state.screen === "reader" ? "reader" : "list"
    try {
      const ans = await cmd<{ Draft: DraftData }>({
        BeginDraft: {
          from: null,
          account: target.account,
          mode,
          parent: target.parent,
        },
      })
      if (ans?.Draft) {
        if (state.compose) actions.closeCompose()
        openDraftInCompose(ans.Draft, returnTo)
      }
    } catch (err) {
      handleError(err, "Couldn't start draft.")
    }
  },

  updateComposeField(field, value) {
    if (!state.compose) return
    state.compose[field] = value
    state.compose.dirty = true
    state.compose.error = ""
    updateComposeStatus()
    if (!state.compose.saving) scheduleAutosave()
  },

  toggleComposeBcc() {
    if (!state.compose) return
    state.compose.bccOpen = !state.compose.bccOpen
    render()
    if (state.compose.bccOpen) {
      queueMicrotask(() => root.querySelector<HTMLInputElement>('.compose-input[aria-label="Bcc"]')?.focus())
    }
  },

  async saveCompose(quiet = false): Promise<boolean> {
    const c = state.compose
    if (!c || c.sending) return false
    if (c.saving) return c.saving
    if (autosaveTimer !== null) {
      window.clearTimeout(autosaveTimer)
      autosaveTimer = null
    }
    c.error = ""
    c.saving = saveDraft(c, quiet)
    updateComposeStatus()
    return c.saving
  },

  async sendCompose() {
    const c = state.compose
    if (!c || c.sending) return
    const toList = parseRecipientInput(c.toText)
    if (toList.length === 0) {
      c.error = "Add at least one recipient in To."
      render()
      return
    }
    const save = c.saving ?? (c.dirty || c.choseFrom ? actions.saveCompose(true) : null)
    c.sending = true
    c.error = ""
    render()
    if (save && !(await save)) {
      c.sending = false
      if (state.compose === c) render()
      return
    }
    if (state.compose !== c) return
    try {
      const ans = await cmd<{ Submission: SubmissionData }>({
        SendDraft: { id: c.draft.id, revision: c.draft.revision },
      })
      const sub = ans.Submission
      if (state.compose !== c) return
      const ret = c.returnTo
      state.compose = null
      state.screen = ret === "reader" && state.reader ? "reader" : "list"
      render()

      const acct = state.dir?.accounts.find((a) => a.info.id === sub.account)
      const manual = sub.waiting?.reason === "manual" || (acct && !acct.rights.can_send)
      if (manual) {
        state.undoStack.push({ kind: "send", op: sub.id, label: "Send" })
        showToast("Kept in the outbox. This mailbox can't send it.", "warn", 7000, {
          label: "Undo",
          run: () => actions.undoLast(),
        })
      } else if (sub.state === "held" && sub.id > 0) {
        const nowMs = state.view?.clock?.now_ms ?? Date.now()
        const holdMs = sub.due_ms && sub.due_ms > nowMs ? sub.due_ms - nowMs : 8000
        state.undoStack.push({ kind: "send", op: sub.id, label: "Sent" })
        showToast("Sent", "quiet", Math.min(12000, Math.max(4000, holdMs)), {
          label: "Undo",
          run: () => actions.undoLast(),
        })
      } else {
        showToast("Sent")
      }
      void loadDraftRows()
    } catch (err) {
      if (state.compose === c) {
        c.sending = false
        c.error = err instanceof CommandFault ? formatFault(err.fault) : formatFault(err)
        render()
      }
    }
  },

  async discardCompose() {
    const c = state.compose
    if (!c || c.sending) return
    if (autosaveTimer !== null) {
      window.clearTimeout(autosaveTimer)
      autosaveTimer = null
    }
    const session = state.info
    const ret = c.returnTo
    state.compose = null
    state.screen = ret === "reader" && state.reader ? "reader" : "list"
    render()
    try {
      if (c.saving) await c.saving
      if (state.info !== session) return
      const { id, revision } = c.draft
      await cmd({ DiscardDraft: { id, revision } })
      showToast("Draft discarded")
      await loadDraftRows()
      if (isDraftsScope(state) && state.screen === "list") render()
    } catch (err) {
      handleError(err, "Couldn't discard draft.")
    }
  },

  closeCompose() {
    const c = state.compose
    if (!c) return
    const empty =
      !c.toText.trim() &&
      !c.ccText.trim() &&
      !c.bccText.trim() &&
      !c.subject.trim() &&
      !c.body.trim() &&
      !c.dirty &&
      !c.saving &&
      c.draft.revision === 1
    if (empty) {
      void cmd({ DiscardDraft: { id: c.draft.id, revision: c.draft.revision } }).catch(() => {})
    } else if (c.dirty || c.saving) {
      void (c.saving ?? actions.saveCompose(true)).then((saved) => { if (saved) void loadDraftRows() })
    }
    const ret = c.returnTo
    state.compose = null
    state.screen = ret === "reader" && state.reader ? "reader" : "list"
    render()
  },

  pickDraftFrom(address: string) {
    const c = state.compose
    if (!c) return
    c.from = address
    c.choseFrom = true
    c.dirty = true
    render()
    void actions.saveCompose(true)
  },

  async setDefaultFrom(account: string, address: string | null) {
    try {
      await cmd({ SetDefaultFrom: { account, address } })
      await loadDirectory()
      showToast(address ? `Default sender set to ${address}` : "Default sender reset")
    } catch (err) {
      handleError(err, "Couldn't update default sender.")
    }
  },

  async addSenderAlias(account: string, pattern: string) {
    try {
      await cmd({ AddSenderAlias: { account, pattern, name: "" } })
      await loadDirectory()
      state.paletteQuery = ""
      state.paletteIndex = 0
      const input = document.getElementById("palette-input") as HTMLInputElement | null
      if (input) input.value = ""
      const listEl = document.getElementById("palette-list")
      if (listEl) renderPaletteList(listEl, state, actions)
      showToast(`Added ${pattern}`)
    } catch (err) {
      handleError(err, "Couldn't add alias.")
    }
  },

  async removeSenderAlias(account: string, pattern: string) {
    try {
      await cmd({ RemoveSenderAlias: { account, pattern } })
      await loadDirectory()
      const listEl = document.getElementById("palette-list")
      if (listEl) renderPaletteList(listEl, state, actions)
      showToast(`Removed ${pattern}`)
    } catch (err) {
      handleError(err, "Couldn't remove alias.")
    }
  },

  openAliases(account?: string) {
    if (account) {
      const entry = state.dir?.accounts.find((item) => item.info.id === account)
      if (!entry || isAccountPigeon(entry.info.kind)) return
      actions.openPalette({ kind: "aliases", account })
      return
    }
    const eligible = (state.dir?.accounts ?? []).filter((a) => !isAccountGoogle(a.info.kind) && !isAccountPigeon(a.info.kind))
    if (eligible.length === 0) {
      showToast("No accounts support custom sender aliases.", "warn")
      actions.closePalette()
    } else if (eligible.length === 1) {
      actions.openPalette({ kind: "aliases", account: eligible[0].info.id })
    } else {
      actions.openPalette({ kind: "aliasAccount" })
    }
  },

  setDensity(density) {
    state.prefs = { ...state.prefs, density }
    savePrefs(state.prefs)
    applyPrefs(state.prefs)
    if (state.settingsOpen) renderOverlay()
  },

  setTextSize(textSize) {
    state.prefs = { ...state.prefs, textSize }
    savePrefs(state.prefs)
    applyPrefs(state.prefs)
    if (state.settingsOpen) renderOverlay()
  },

  setLayout(layout) {
    if (state.prefs.layout === layout) return
    const prevPreset = getSkin(state.prefs.layout).preset
    state.prefs = { ...state.prefs, layout }
    savePrefs(state.prefs)
    applyPrefs(state.prefs)
    render()
    if (getSkin(layout).preset !== prevPreset && state.screen !== "login" && state.screen !== "loading") {
      void loadView({ quiet: true })
    }
  },

  resetPrefs() {
    state.prefs = { ...DEFAULT_PREFS, layout: state.prefs.layout }
    savePrefs(state.prefs)
    applyPrefs(state.prefs)
    if (state.settingsOpen) renderOverlay()
  },
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable
}

function moveCursor(delta: number): void {
  const ids = listCursorIds()
  if (ids.length === 0) return
  if (!state.cursorKey) {
    state.cursorKey = delta > 0 ? ids[0] : ids[ids.length - 1]
  } else {
    const idx = ids.indexOf(state.cursorKey)
    if (idx === -1) state.cursorKey = delta > 0 ? ids[0] : ids[ids.length - 1]
    else state.cursorKey = ids[Math.max(0, Math.min(ids.length - 1, idx + delta))]
  }
  applyCursorDom(true)
}

window.addEventListener("keydown", (ev) => {
  if (state.screen === "login" || state.screen === "loading") return
  const mod = ev.metaKey || ev.ctrlKey
  const key = ev.key

  // Global chords
  if (mod && ev.shiftKey && !ev.altKey && key.toLowerCase() === "a" && state.screen !== "compose" &&
      !state.settingsOpen && state.palette.kind === "closed" && !isTypingTarget(ev.target)) {
    ev.preventDefault()
    actions.openAddAccount()
    return
  }
  if (mod && !ev.altKey && !ev.shiftKey && key.toLowerCase() === "k") {
    ev.preventDefault()
    if (state.palette.kind === "closed") actions.openPalette({ kind: "commands" })
    else actions.closePalette()
    return
  }
  if (mod && !ev.altKey && !ev.shiftKey && key === ",") {
    ev.preventDefault()
    if (state.settingsOpen) actions.closeSettings()
    else actions.openSettings()
    return
  }
  if (mod && !ev.altKey && state.screen === "compose" && state.compose && !state.compose.sending &&
      state.palette.kind === "closed" && !state.settingsOpen && !state.foldersOpen) {
    if (ev.shiftKey && key.toLowerCase() === "f") {
      ev.preventDefault()
      if (canPickFrom(state, state.compose.draft.account, state.compose.from)) {
        actions.openPalette({ kind: "fromDraft", account: state.compose.draft.account })
      }
      return
    }
    if (!ev.shiftKey && (key === "Enter" || key.toLowerCase() === "s")) {
      ev.preventDefault()
      const acct = state.dir?.accounts.find((a) => a.info.id === state.compose!.draft.account)
      if (key === "Enter" && (!acct || acct.rights.can_send)) void actions.sendCompose()
      else void actions.saveCompose(false)
      return
    }
  }

  // Escape hierarchy
  if (key === "Escape") {
    if (state.palette.kind !== "closed") {
      ev.preventDefault()
      actions.closePalette()
      return
    }
    if (state.settingsOpen) {
      ev.preventDefault()
      actions.closeSettings()
      return
    }
    if (state.foldersOpen) {
      ev.preventDefault()
      actions.closeFolders()
      return
    }
    if (state.screen === "compose") {
      ev.preventDefault()
      actions.closeCompose()
      return
    }
    if (state.screen === "reader") {
      ev.preventDefault()
      actions.backFromReader()
      return
    }
    if (state.searchQuery !== null) {
      ev.preventDefault()
      actions.exitSearch()
      return
    }
    if (state.cursorKey !== null) {
      ev.preventDefault()
      state.cursorKey = null
      applyCursorDom(false)
      return
    }
    return
  }

  // Ignore single-key shortcuts while an overlay is open or typing in a field
  if (state.palette.kind !== "closed" || state.settingsOpen || state.foldersOpen) return
  if (state.screen === "compose" || isTypingTarget(ev.target)) return
  if (mod || ev.altKey) return

  const lower = key.toLowerCase()

  if (lower === "c") {
    ev.preventDefault()
    actions.startDraft("New")
    return
  }
  if (lower === "z") {
    ev.preventDefault()
    actions.undoLast()
    return
  }

  if (state.screen === "list") {
    if (lower === "j" || key === "ArrowDown") {
      ev.preventDefault()
      moveCursor(1)
    } else if (lower === "k" || key === "ArrowUp") {
      ev.preventDefault()
      moveCursor(-1)
    } else if (key === "Enter" && state.cursorKey) {
      ev.preventDefault()
      if (state.cursorKey.startsWith("draft:")) {
        const id = state.cursorKey.slice(6)
        const d = state.draftRows.find((x) => x.id === id)
        if (d) actions.openDraftRow(d)
      } else {
        const t = findThreadByCursor(state.cursorKey)
        if (t) actions.openThread(t)
      }
    } else if (lower === "e") {
      const t = findThreadByCursor(state.cursorKey)
      if (t) {
        ev.preventDefault()
        actions.archiveKey(t.key)
      }
    } else if (key === "#") {
      const t = findThreadByCursor(state.cursorKey)
      if (t) {
        ev.preventDefault()
        actions.trashKey(t.key)
      }
    } else if (lower === "s") {
      const t = findThreadByCursor(state.cursorKey)
      if (t) {
        ev.preventDefault()
        actions.toggleStar(t.key, t.facts.starred)
      }
    } else if (lower === "u") {
      const t = findThreadByCursor(state.cursorKey)
      if (t) {
        ev.preventDefault()
        actions.toggleRead(t.key, t.facts.unread)
      }
    } else if (lower === "r") {
      if (findThreadByCursor(state.cursorKey)) {
        ev.preventDefault()
        actions.startDraft("Reply")
      }
    } else if (lower === "a") {
      if (findThreadByCursor(state.cursorKey)) {
        ev.preventDefault()
        actions.startDraft("ReplyAll")
      }
    } else if (lower === "f") {
      if (findThreadByCursor(state.cursorKey)) {
        ev.preventDefault()
        actions.startDraft("Forward")
      }
    }
    return
  }

  if (state.screen === "reader" && getSkin(state.prefs.layout).hasSplitPane && window.innerWidth >= 768) {
    if (lower === "j") {
      ev.preventDefault()
      moveCursor(1)
      return
    }
    if (lower === "k") {
      ev.preventDefault()
      moveCursor(-1)
      return
    }
    if (key === "Enter" && state.cursorKey) {
      ev.preventDefault()
      if (state.cursorKey.startsWith("draft:")) {
        const id = state.cursorKey.slice(6)
        const d = state.draftRows.find((x) => x.id === id)
        if (d) void actions.openDraftRow(d)
      } else {
        const t = findThreadByCursor(state.cursorKey)
        if (t && (!state.reader || threadCursorId(state.reader.key) !== state.cursorKey)) {
          actions.openThread(t)
        }
      }
      return
    }
  }

  if (state.screen === "reader" && state.reader?.page) {
    const p = state.reader.page
    const last = p.messages[p.messages.length - 1]
    const anyUnread = p.messages.some((m) => m.header.unread)
    const anyStarred = p.messages.some((m) => m.header.starred)
    if (lower === "e") {
      ev.preventDefault()
      actions.archiveKey(p.key, true)
    } else if (key === "#") {
      ev.preventDefault()
      actions.trashKey(p.key, true)
    } else if (lower === "s") {
      ev.preventDefault()
      actions.toggleStar(p.key, anyStarred)
    } else if (lower === "u") {
      ev.preventDefault()
      actions.toggleRead(p.key, anyUnread)
    } else if (lower === "r" && last) {
      ev.preventDefault()
      actions.startDraft("Reply", p.key.account, last.header.id)
    } else if (lower === "a" && last) {
      ev.preventDefault()
      actions.startDraft("ReplyAll", p.key.account, last.header.id)
    } else if (lower === "f" && last) {
      ev.preventDefault()
      actions.startDraft("Forward", p.key.account, last.header.id)
    }
  }
})

async function openMailbox(): Promise<void> {
  state.screen = "loading"
  state.loginBusy = false
  state.loginError = ""
  render()

  try {
    state.info = await fetchInfo()
  } catch (err) {
    if (err instanceof AuthError) {
      if (outlookCallback) enterLogin("Sign in, then retry the Outlook connection.")
      outlookCallback = null
    } else {
      state.loginError = err instanceof Error && !(err instanceof TypeError)
        ? err.message : "Couldn’t reach Pigeon. Check your connection."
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
  if (socket) socket.close()
  socket = connectSocket({
    onRefresh: () => scheduleRefresh(),
    onStatus: (offline) => {
      if (state.offline !== offline) {
        state.offline = offline
        updateBandOnly()
      }
    },
    onUnauthorized: () => enterLogin(""),
  })

  try {
    await Promise.all([loadDirectory(), loadView(), loadDraftRows()])
    if (state.screen === "list") render()
  } catch (err) {
    if (!(err instanceof AuthError)) {
      state.listError = formatFault(err)
      state.loadingList = false
      render()
    }
  }
}

async function completeOutlookCallback(): Promise<boolean> {
  if (!outlookCallback) return true
  if (outlookCallback.error) {
    showToast("Outlook connection was cancelled.")
    return true
  }
  if (!outlookCallback.code || !outlookCallback.state) {
    showToast("Outlook connection could not be completed.", "bad", 6000)
    return true
  }
  try {
    await finishOutlookConnection(outlookCallback.code, outlookCallback.state)
    showToast("Outlook connected.")
    return true
  } catch (err) {
    if (err instanceof AuthError) {
      enterLogin("Sign in, then retry the Outlook connection.")
      return false
    }
    showToast(err instanceof Error ? err.message : "Couldn’t connect Outlook. Try again.", "bad", 6000)
    return true
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") scheduleRefresh()
})

window.addEventListener("online", () => {
  if (state.screen === "loading" && state.loginError) void openMailbox()
})

if (authRoute) {
  enterLogin(authRoute.valid ? "" : "This passkey link is invalid or has expired. Ask Pigeon for a new link.")
} else {
  void openMailbox()
}
