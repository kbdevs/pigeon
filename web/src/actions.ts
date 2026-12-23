import type {
  AccountEntry, AppState, Category, ConvKey, DensityId, DraftMode, DraftRowData, MessageAttachment, SettingsPage, SortingRules, TextSizeId, ThreadRow, UiKind,
} from "./types"

export type AccountProvider = "gmail" | "icloud" | "yahoo" | "fastmail" | "aol" | "zoho"

export interface Actions {
  // Account
  login: () => Promise<void>
  enroll: () => Promise<void>
  logout: () => Promise<void>
  addAccount: (provider: AccountProvider, address: string, password: string, alias?: string) => Promise<void>
  connectOutlook: () => Promise<void>
  setInInbox: (account: string, shown: boolean) => Promise<void>
  /** Opens Settings where the account gets a new app password, or connects Outlook again. */
  renewAccount: (account: AccountEntry) => void
  removeAccount: (account: string) => void
  setName: (name: string) => Promise<void>
  openAddAccount: () => void
  /** An account moved to another group. */
  regroup: () => void
  // Navigation
  openScope: (scope: string, tab?: string | null) => void
  selectTab: (tab: string) => void
  toggleUnreadOnly: () => void
  toggleFolders: () => void
  closeFolders: () => void
  openSettings: (page?: SettingsPage) => void
  closeSettings: () => void
  openPalette: () => void
  closePalette: () => void
  setPaletteQuery: (query: string) => void
  setPaletteIndex: (index: number, scroll?: boolean) => void
  // List and search
  setCursor: (key: string | null) => void
  openThread: (thread: ThreadRow) => void
  openDraftRow: (row: DraftRowData) => void
  discardDraftRow: (row: DraftRowData) => void
  hidesDraft: (id: string) => boolean
  loadMore: (again?: boolean) => void
  tryAgain: () => void
  runSearch: (query: string) => void
  exitSearch: () => void
  checkNow: () => void
  select: (id: string, range?: boolean) => void
  selectAll: () => void
  clearSelection: () => void
  selectedKeys: () => ConvKey[]
  // Messages
  archive: (keys: ConvKey[]) => void
  trash: (keys: ConvKey[]) => void
  file: (keys: ConvKey[], category: Category) => void
  setRead: (keys: ConvKey[], read: boolean) => void
  toggleStar: (key: ConvKey, starred: boolean) => void
  // Reader
  backFromReader: () => void
  openNeighbor: (step: number) => void
  openAgain: () => void
  toggleQuoted: (message: string) => void
  toggleView: (message: string) => void
  toggleDetails: (message: string) => void
  showImages: (message: string) => void
  copyCode: (code: string) => void
  copyText: (text: string, notice: string) => void
  downloadAttachment: (key: ConvKey, message: string, file: MessageAttachment) => void
  // Writing
  startDraft: (mode: DraftMode, options?: { row?: ThreadRow | null; ai?: boolean; to?: string; cc?: string; subject?: string; body?: string }) => void
  // Preferences
  sortingRules: (action: "read" | "undo" | "reset") => Promise<SortingRules>
  setDensity: (density: DensityId) => void
  setTextSize: (size: TextSizeId) => void
  setLayout: (layout: UiKind) => void
  setImages: (on: boolean) => void
}

export type { AppState }
