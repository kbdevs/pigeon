/** “mail” has mailboxes on the left, “classic” adds a reading pane, “zen” shows only the list. */
export type UiKind = "zen" | "classic" | "mail"

export interface ConvKey {
  account: string
  id: string
}

export interface CountPair {
  total: number
  unread: number
}

export interface Identity {
  address: string
  name: string
  default: boolean
  verified: boolean
  signature?: string
  signature_html?: string
}

export type Category = "Primary" | "Transactions" | "Updates" | "Promotions"

export interface SenderAlias {
  pattern: string
  name: string
}

export interface AccountInfo {
  id: string
  name: string
  kind: string
  owner: string
  address: string
  hue?: number
  filing?: string
}

export interface AccountRights {
  can_draft: boolean
  can_send: boolean
  open: boolean
  mark: string
  star: string
  archive: string
  trash: string
  remote_writes: boolean
}

export interface AccountEntry {
  info: AccountInfo
  identities: Identity[]
  sender_aliases: SenderAlias[]
  in_inbox?: boolean
  provider?: string
  rights: AccountRights
  trouble: string | null
  /** The trouble goes away with a new app password, or by connecting Outlook again. */
  needs_sign_in?: boolean
  sync: string
  pending_changes?: number
}

export interface MailboxEntry {
  account: string
  id: string
  name: string
  role: string
  count: CountPair
  parent: string | null
  leaf: string
  depth: number
  hidden: boolean
}

export interface DirectoryData {
  keep_draft_copy: boolean
  repairing: boolean
  network: string
  download_anyway: boolean
  auto_images: boolean
  revision: number
  auto_archive_signin: boolean
  /** What people read next to the address on everything the owner sends */
  name?: string
  accounts: AccountEntry[]
  boxes: MailboxEntry[]
  unified: MailboxEntry[]
  inbox: CountPair
  starred: CountPair
}

export interface ViewClock {
  now_ms: number
  offset_s: number
  zone: string
  hour12: boolean
}

export interface ThreadFacts {
  account: string
  id: string
  subject: string
  date: number
  category: string | null
  team: boolean
  unread: boolean
  starred: boolean
  attachment: boolean
  invite: boolean
  messages: number
  sender: string
  sender_icon?: string | null
  preview: string
  sender_address: string
  unread_count: number
  draft: boolean
  basis?: string | null
  arrived_at?: string | null
}

export interface ThreadPerson {
  name: string
  address: string
  me: boolean
  sender: boolean
}

/** What the server found in a sign-in email. */
export interface SignInMail {
  code?: string
  link?: string
  service?: string
}

export interface ThreadRow {
  key: ConvKey
  facts: ThreadFacts
  participants: string
  people: ThreadPerson[]
  lead: string
  mailboxes: string[]
  fresh: boolean
  impostor: unknown
  signin: SignInMail | null
}

export type ViewRow =
  | { Heading: { key: string; label: string; count: number } }
  | { Thread: ThreadRow }

export interface ViewTab {
  id: string
  name: string
  unread: number
}

export interface ViewData {
  first_ordinal: number
  first_conversation: number
  revision: number
  epoch: number
  clock: ViewClock
  title: string
  rows_total: number
  count: CountPair
  rows: ViewRow[]
  next: string | null
  tabs: ViewTab[]
  active_tab: string | null
}

export interface SearchHit {
  row: ThreadRow
  matches?: {
    subject?: Array<[number, number]>
    preview?: Array<[number, number]>
  }
  server?: boolean
}

export interface SearchPageData {
  revision: number
  top: number
  hits: SearchHit[]
  total: number
  more: boolean
  next: string | null
}

export interface MailAddress {
  name: string
  address: string
}

/** Someone to write to, with the logo of the company they write from. */
export interface Person extends MailAddress {
  icon?: string | null
}

export interface MessageAttachment {
  id: string
  name: string
  size: number
  mime: string
  downloadable: boolean
  inline: boolean
  cached: boolean
  too_large?: boolean
  original_name?: string | null
}

export interface MessagePart {
  id: string
  mime: string
  bytes: number
  attachment: boolean
  cached: boolean
}

export interface ReaderMessageHeader {
  id: string
  sender_icon?: string | null
  date: number
  from: MailAddress | null
  to: MailAddress[]
  cc: MailAddress[]
  replyTo?: MailAddress[]
  preview: string
  quoted: string | null
  attachments: MessageAttachment[]
  parts: MessagePart[]
  mailboxes: string[]
  mime: string
  fetchable: boolean
  text: string
  clipped: boolean
  unread: boolean
  starred: boolean
  images_allowed: boolean
  images_guarded: boolean
  automated: string | null
  problem: string | null
  arrived_at: string | null
}

export interface ReaderMessage {
  text_cut: unknown
  from_raw: string
  text: string
  from_me: boolean
  header: ReaderMessageHeader
  content: string
  impostor: unknown
  signin?: SignInMail | null
}

export interface RichBodyData {
  html: string
  inline_images: unknown[]
  legacy_metadata: boolean
}

export interface ReaderPage {
  earlier: string | null
  failure: string | null
  failed: number
  ready: number
  key: ConvKey
  title: string
  revision: number
  total: number
  messages: ReaderMessage[]
}

export interface ReaderWithBodiesData {
  page: ReaderPage
  bodies: Array<[string, RichBodyData | null]>
}

export type DraftMode = "New" | "Reply" | "ReplyAll" | "Forward"

export interface DraftFields {
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  track_opens?: boolean
}

export interface TrackedMessage {
  id: string
  account: string
  subject: string
  sent: number
  opened: number | null
}

export interface DraftFile {
  id: string
  name?: string
  mime?: string
  size?: number
}

export interface DraftData {
  server: string
  other_version: string | null
  quote: string
  from: string
  id: string
  account: string
  revision: number
  mode: DraftMode
  fields: DraftFields
  thread: string | null
  parent_id: string | null
  refs: string[]
  attachments: DraftFile[]
  /** Names of files that are too large to forward */
  left_out?: string[]
}

export interface DraftRowData {
  on_server: boolean
  account: string
  id: string
  local: boolean
  revision: number
  conversation: string | null
  to: string[]
  subject: string
  preview: string
  date: number
}

export interface SubmissionData {
  id: number
  account: string
  state: string
  due_ms: number | null
  waiting: { reason?: string; next_try_ms?: number } | null
  failure: string | null
}

export interface ServerInfo {
  version: string
  protocol: number
  local?: boolean
  outlook?: boolean
}

export type DensityId = "compact" | "default" | "roomy"
export type TextSizeId = 90 | 100 | 110 | 125

export interface Prefs {
  density: DensityId
  textSize: TextSizeId
  layout: UiKind
  /** Load pictures from the web as soon as a message opens */
  images: boolean
  /** Inboxes show only unread mail, until someone turns it off */
  unreadOnly: boolean
}

export type Screen = "loading" | "login" | "list" | "reader"

export type SettingsPage = "general" | "accounts" | "sorting" | "tracked"

export interface SortingRules {
  categories: Array<{ name: string; text: string }>
  rules: string[]
  undo: boolean
  changed: boolean
  lessons: Array<{ id: string; at: number; from: string | null; to: string; subject: string; note: string | null; waiting: boolean }>
}

export interface ToastState {
  id: number
  text: string
  tone: "quiet" | "warn" | "bad"
  action?: { label: string; run: () => void }
}

/** What the model wrote, or where it is with that. */
export interface WriterState {
  phase: "resting" | "asking" | "writing" | "arriving"
  /** What the email should say. It survives a failure, Stop and Undo, so nobody types it twice. */
  wish: string
  problem: string
  last: { wish: string; before: { body: string; subject: string }; after: string } | null
}

/** A file on its way to the draft */
export interface Upload {
  id: string
  name: string
  size: number
  sent: number
}

export type RecipientField = "toText" | "ccText" | "bccText"

export interface ComposeState {
  /** Stays the same while the draft on the server comes and goes */
  id: string
  /** Null until something is worth saving */
  draft: DraftData | null
  account: string
  mode: DraftMode
  /** The message this answers or forwards */
  parent: ConvKey | null
  /** Right under that message, or in its own window */
  place: "reply" | "window"
  size: "normal" | "small" | "large"
  from: string
  toText: string
  ccText: string
  bccText: string
  subject: string
  body: string
  trackOpens: boolean
  copies: boolean
  /** Files of the forwarded message, while the server is still adding them */
  coming: DraftFile[]
  editSubject: boolean
  showQuote: boolean
  /** Nobody has touched it since it was made, so closing it leaves nothing behind */
  fresh: boolean
  /** What someone changed before the server answered */
  touched: Set<string>
  dirty: boolean
  work: Promise<unknown>
  saving: Promise<boolean> | null
  timer: number
  uploads: Upload[]
  error: string
  writer: WriterState
  suggest: { field: RecipientField; people: Person[]; index: number } | null
}

export interface ReaderState {
  key: ConvKey
  /** What the list already knew, so the top of the page never waits for the body */
  row: ThreadRow | null
  /** The order in the list when it was opened, for the way to the next one */
  order: ConvKey[]
  backLabel: string
  loading: boolean
  error: string
  page: ReaderPage | null
  bodies: Map<string, string>
  copiedCode: string | null
  showQuoted: Set<string>
  imagesAllowed: Set<string>
  /** Shown as plain text, or with the colors of the sender, against the usual choice */
  otherView: Set<string>
  details: Set<string>
  /** Files on their way, and how much of each is here, from 0 to 1 */
  downloading: Map<string, number>
}

export interface AppState {
  screen: Screen
  info: ServerInfo | null
  prefs: Prefs
  dir: DirectoryData | null
  revision: number
  offline: boolean
  checking: boolean
  // List state
  scope: string
  tab: string | null
  epoch: number
  view: ViewData | null
  rows: ViewRow[]
  draftRows: DraftRowData[]
  nextCursor: string | null
  loadingList: boolean
  loadingMore: boolean
  /** The last page did not come. The next try is up to the person. */
  moreFailed: boolean
  listError: string
  cursorKey: string | null // `${account}\x1f${id}` or `draft:${id}`
  selected: Set<string> // the same keys
  // Search state
  searchQuery: string | null
  searchHits: SearchHit[]
  searchTotal: number
  searchNext: string | null
  // Sub-screens
  reader: ReaderState | null
  composers: ComposeState[]
  // Overlays
  paletteOpen: boolean
  paletteQuery: string
  paletteIndex: number
  foundMail: { query: string; hits: SearchHit[] }
  foldersOpen: boolean
  settingsOpen: false | SettingsPage
  // Feedback
  toasts: ToastState[]
  // Login
  loginError: string
  loginNotice: string
  loginBusy: boolean
  nativeCallback: string
}
