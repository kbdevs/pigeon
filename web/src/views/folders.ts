import type { Actions } from "../actions"
import { el } from "../dom"
import { fmtCount } from "../format"
import { icon, type IconName } from "../icons"
import { GROUPS, groupOf, groupScope, setGroup, type Group } from "../people"
import { groupsInUse, unreadIn } from "../state"
import type { AccountEntry, AppState } from "../types"
import { openMenu, type MenuEntry } from "./menu"

const GROUP_ICONS: Record<Group, IconName> = { Personal: "house", Work: "briefcase", School: "cap" }

function row(label: Array<Node | string>, count: number, active: boolean, run: () => void, more: { symbol?: IconName; note?: string; key: string; menu?: () => MenuEntry[]; title?: string }): HTMLElement {
  return el("button", {
    class: `nav-row${active ? " is-active" : ""}${more.symbol ? "" : " is-account"}`, type: "button", "aria-current": active ? "page" : undefined, title: more.title, dataset: { key: more.key }, onClick: run,
    onContextmenu: more.menu ? (ev: MouseEvent) => {
      ev.preventDefault()
      openMenu({ x: ev.clientX, y: ev.clientY }, more.title ?? "Mailbox", more.menu!())
    } : undefined,
  }, more.symbol ? icon(more.symbol, 17) : null, el("span", { class: "nav-name" }, ...label, more.note ? el("span", { class: "nav-note" }, more.note) : null),
  count > 0 ? el("span", { class: "nav-count" }, fmtCount(count)) : null)
}

export const groupMenu = (account: AccountEntry, actions: Actions): MenuEntry[] => GROUPS.map((group) => ({
  label: group, checked: groupOf(account) === group, run: () => { setGroup(account.info.id, group); actions.regroup() } }))

/** How to sign in again: with a new app password, or at Microsoft. */
export const renewLabel = (account: AccountEntry): string => account.provider === "outlook" ? "Connect Outlook again" : "New app password"

/** Everything else that can happen to one account */
export function accountMenu(account: AccountEntry, actions: Actions): MenuEntry[] {
  return [
    ...(account.trouble ? [{ label: "Check again", icon: "refresh" as const, run: () => actions.checkNow() }] : []),
    { label: renewLabel(account), icon: "key", run: () => actions.renewAccount(account) },
    { label: "Remove account", icon: "trash", run: () => actions.removeAccount(account.info.id) },
  ]
}

function rowMenu(account: AccountEntry, state: AppState, actions: Actions): MenuEntry[] {
  const { id } = account.info, shown = account.in_inbox !== false
  return ["Group", ...groupMenu(account, actions), null,
    ...((state.dir?.accounts.length ?? 0) > 1 ? [{ label: shown ? "Keep out of Inbox" : "Show in Inbox", icon: "inbox" as const, run: () => void actions.setInInbox(id, !shown) }] : []),
    ...accountMenu(account, actions)]
}

/** Every place mail can be. A group is an inbox of its own, and its accounts sit under it. */
export function mailboxes(state: AppState, actions: Actions): HTMLElement {
  const { dir, scope } = state, open = (to: string) => () => { actions.closeFolders(); actions.openScope(to) }
  const nav = el("nav", { class: "nav", "aria-label": "Mailboxes" })
  if (!dir) return nav
  const starred = dir.starred.unread, drafts = state.draftRows.filter((draft) => !actions.hidesDraft(draft.id)).length
  nav.append(
    row(["Inbox"], dir.inbox.unread, scope === "@inboxes", open("@inboxes"), { symbol: "inbox", key: "@inboxes" }),
    row(["Starred"], starred, scope === "@starred", open("@starred"), { symbol: "star", key: "@starred" }),
    row(["Drafts"], drafts, scope === "@drafts", open("@drafts"), { symbol: "file", key: "@drafts" }),
    row(["Tracked"], 0, state.settingsOpen === "tracked", () => { actions.closeFolders(); actions.openSettings("tracked") }, { symbol: "eye", key: "@tracked" }))
  if (dir.accounts.length < 2) return nav
  for (const { group, accounts } of groupsInUse(state)) {
    nav.append(el("div", { class: "nav-group", dataset: { key: group } },
      row([group], accounts.reduce((sum, a) => sum + unreadIn(state, a.info.id), 0), scope === groupScope(group), open(groupScope(group)), { symbol: GROUP_ICONS[group], key: groupScope(group) }),
      ...accounts.map((account) => {
        const { id, address } = account.info, [local, domain] = address.split("@"), inbox = dir.boxes.find((box) => box.account === id && box.role === "inbox")?.id ?? id
        return row([el("bdi", { class: "nav-address", dir: "ltr" }, local, domain ? el("i", null, "@" + domain) : null)], unreadIn(state, id), scope === inbox, open(inbox), {
          key: inbox, title: address, note: account.trouble ?? (account.in_inbox === false ? "Not in Inbox" : undefined), menu: () => rowMenu(account, state, actions),
        })
      })))
  }
  return nav
}

/** The same places as a menu, where the window has no room for them. */
export function renderFolders(state: AppState, actions: Actions): HTMLElement {
  return el("div", { class: "scrim is-clear", onMousedown: (ev: MouseEvent) => { if (ev.target === ev.currentTarget) actions.closeFolders() } },
    el("div", { class: "folders-pop" }, mailboxes(state, actions)))
}
