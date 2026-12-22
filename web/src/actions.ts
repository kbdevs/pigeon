import type { UiKind } from "./skins/types"
import type {
  ComposeState,
  ConvKey,
  DensityId,
  DraftMode,
  DraftRowData,
  MessageAttachment,
  PaletteMode,
  TextSizeId,
  ThreadRow,
} from "./types"

export interface Actions {
  // Auth
  login: () => Promise<void>
  enroll: () => Promise<void>
  logout: () => Promise<void>
  addAccount: (provider: "gmail" | "icloud" | "yahoo" | "fastmail" | "aol" | "zoho", address: string, password: string, alias?: string) => Promise<void>
  connectOutlook: () => Promise<void>
  setInInbox: (account: string, shown: boolean) => Promise<void>
  openAddAccount: () => void
  // Navigation
  openScope: (scope: string, tab?: string | null) => void
  selectTab: (tabId: string) => void
  toggleFolders: () => void
  closeFolders: () => void
  openSettings: (section?: "settings" | "tracking") => void
  closeSettings: () => void
  openPalette: (mode?: PaletteMode) => void
  closePalette: () => void
  setPaletteQuery: (q: string) => void
  setPaletteIndex: (i: number) => void
  // List & Search
  setCursor: (key: string | null) => void
  openThread: (thread: ThreadRow) => void
  openDraftRow: (row: DraftRowData) => void
  loadMore: () => void
  runSearch: (query: string) => void
  exitSearch: () => void
  checkNow: () => void
  // Mail mutations
  archiveKey: (key: ConvKey, leaveReader?: boolean) => void
  trashKey: (key: ConvKey, leaveReader?: boolean) => void
  toggleStar: (key: ConvKey, currentlyStarred: boolean) => void
  toggleRead: (key: ConvKey, currentlyUnread: boolean) => void
  undoLast: () => void
  // Reader
  backFromReader: () => void
  toggleMessage: (msgId: string) => void
  toggleQuoted: (msgId: string) => void
  showImages: (msgId: string) => void
  loadEarlierMessages: () => void
  copyOtp: (code: string) => void
  downloadAttachment: (key: ConvKey, messageId: string, att: MessageAttachment) => void
  // Compose
  startDraft: (mode: DraftMode, account?: string, parentMsgId?: string) => void
  updateComposeField: <K extends "toText" | "ccText" | "bccText" | "subject" | "body" | "trackOpens">(field: K, value: ComposeState[K]) => void
  toggleComposeBcc: () => void
  saveCompose: (quiet?: boolean) => Promise<boolean>
  sendCompose: () => Promise<void>
  discardCompose: () => Promise<void>
  closeCompose: () => void
  pickDraftFrom: (address: string) => void
  // Identities & aliases
  setDefaultFrom: (account: string, address: string | null) => Promise<void>
  addSenderAlias: (account: string, pattern: string) => Promise<void>
  removeSenderAlias: (account: string, pattern: string) => Promise<void>
  openAliases: (account?: string) => void
  // Preferences
  setDensity: (density: DensityId) => void
  setTextSize: (size: TextSizeId) => void
  setLayout: (layout: UiKind) => void
  resetPrefs: () => void
}
