import { GROUPS, groupFromScope, groupOf } from "./people"
import type { AppState, Category, ConvKey, ThreadRow } from "./types"

export const CATEGORIES: Category[] = ["Primary", "Transactions", "Updates", "Promotions"]

export function threadCursorId(key: ConvKey): string {
  return `${key.account}\x1f${key.id}`
}

export function draftCursorId(id: string): string {
  return `draft:${id}`
}

export function isDraftsScope(state: AppState): boolean {
  return state.scope === "@drafts" || state.dir?.boxes.some((box) => box.id === state.scope && box.role === "drafts") === true
}

/** Inboxes have categories and share the unread filter. */
export function isInboxScope(state: AppState): boolean {
  return state.scope === "@inboxes" || groupFromScope(state.scope) !== null || state.dir?.boxes.some((box) => box.id === state.scope && box.role === "inbox") === true
}

/** How the server knows this place. */
export function wireScope(state: AppState): unknown {
  if (state.scope === "@inboxes") return "Inboxes"
  if (state.scope === "@starred") return "Starred"
  const group = groupFromScope(state.scope)
  return group ? { Accounts: (state.dir?.accounts ?? []).filter((a) => groupOf(a) === group).map((a) => a.info.id) } : { Mailbox: state.scope }
}

export function visibleThreads(state: AppState): ThreadRow[] {
  if (state.searchQuery !== null) return state.searchHits.map((hit) => hit.row)
  return state.rows.flatMap((row) => ("Thread" in row ? [row.Thread] : []))
}

export function placeTitle(state: AppState): string {
  if (state.searchQuery !== null) return "Search"
  if (state.scope === "@inboxes") return "Inbox"
  const group = groupFromScope(state.scope)
  if (group) return group
  const shared = state.dir?.unified.find((box) => box.id === state.scope)
  if (shared) return shared.name
  const box = state.dir?.boxes.find((other) => other.id === state.scope)
  return state.dir?.accounts.find((a) => a.info.id === box?.account)?.info.address ?? box?.name ?? "Mail"
}

/** Groups that have an account, in a fixed order. */
export function groupsInUse(state: AppState) {
  const accounts = state.dir?.accounts ?? []
  return GROUPS.map((group) => ({ group, accounts: accounts.filter((a) => groupOf(a) === group) })).filter((entry) => entry.accounts.length > 0)
}

export function unreadIn(state: AppState, account: string): number {
  return state.dir?.boxes.find((box) => box.account === account && box.role === "inbox")?.count.unread ?? 0
}
