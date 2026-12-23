import type { AccountEntry, MailAddress, Person, ThreadRow } from "./types"

// Names

/** Names for addresses seen while reading, so a chip can say “Ada” instead of an address. */
const names = new Map<string, string>()

export function remember(person: MailAddress | null | undefined): void {
  const name = person?.name?.trim(), address = person?.address?.trim().toLowerCase()
  if (name && address && name.toLowerCase() !== address) names.set(address, name)
}

export function nameOf(address: string): string | undefined {
  return names.get(address.trim().toLowerCase())
}

/** One or two letters for a sender without a logo. */
export function initials(name: string): string {
  const words = name.split(/[^\p{L}\p{N}'’]+/u).filter(Boolean)
  const first = [...(words[0] ?? "")][0]?.toUpperCase() ?? ""
  return words.length > 1 && !name.includes("@") ? first + [...words[words.length - 1]][0].toUpperCase() : first
}

// Recipients

/** Enough to send. The server makes the final decision. */
export function isAddress(value: string): boolean {
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/.test(value)
}

export function parseRecipients(raw: string): string[] {
  return raw.split(/[,;\n]+/).map((part) => part.trim()).filter(Boolean)
}

/** Typed recipients, split into finished addresses and the one still being typed. */
export function readRecipients(text: string): { done: string[]; typing: string } {
  const cut = Math.max(text.lastIndexOf(","), text.lastIndexOf(";"), text.lastIndexOf("\n"))
  // Keep a trailing space. A name being typed can have two words.
  return cut < 0 ? { done: [], typing: text } : { done: parseRecipients(text.slice(0, cut)), typing: text.slice(cut + 1).trimStart() }
}

export function recipientText(done: string[], typing = ""): string {
  return done.map((address) => address + ", ").join("") + typing
}

/** Nobody reads mail sent to these. */
const NOBODY = /^(?:no-?_?\.?reply|do-?not-?reply|bounces?|mailer-daemon|notifications?|alerts?)\b/i

const starts = ({ name, address }: MailAddress, query: string) => address.toLowerCase().startsWith(query) ||
  name.toLowerCase().split(/\s+/).some((word) => word.startsWith(query))

/** People already in this mail, best match first. */
export function peopleIn(rows: ThreadRow[], text: string): Person[] {
  const query = text.trim().toLowerCase(), seen = new Set<string>()
  if (query.length < 2) return []
  const found: Person[] = []
  for (const { facts } of rows) {
    const address = facts.sender_address?.trim() ?? "", key = address.toLowerCase()
    if (!isAddress(address) || seen.has(key) || NOBODY.test(key) || !`${key} ${facts.sender.toLowerCase()}`.includes(query)) continue
    seen.add(key)
    found.push({ name: facts.sender.trim(), address, icon: facts.sender_icon })
  }
  return [...found.filter((person) => starts(person, query)), ...found.filter((person) => !starts(person, query))].slice(0, 6)
}

/** People whose names came up while reading, such as everyone else on a message. */
export function knownPeople(text: string): MailAddress[] {
  const query = text.trim().toLowerCase()
  if (query.length < 2) return []
  return Array.from(names, ([address, name]) => ({ name, address })).filter((person) => starts(person, query) && !NOBODY.test(person.address)).slice(0, 6)
}

// Groups. Each device keeps its own, like the iPhone app does.

export type Group = "Personal" | "Work" | "School"
export const GROUPS: Group[] = ["Personal", "Work", "School"]
const GROUP_KEY = "pigeon.web.groups.v1"
const PERSONAL = new Set(["gmail.com", "googlemail.com", "icloud.com", "me.com", "mac.com", "hotmail.com", "outlook.com", "live.com",
  "yahoo.com", "aol.com", "fastmail.com", "proton.me"])

let chosen: Record<string, Group> | null = null

function choices(): Record<string, Group> {
  if (!chosen) {
    try { chosen = JSON.parse(localStorage.getItem(GROUP_KEY) ?? "{}") as Record<string, Group> } catch { chosen = {} }
  }
  return chosen
}

export function suggestedGroup(address: string): Group {
  const [local, domain = ""] = address.toLowerCase().split("@")
  if (domain.endsWith(".edu") || domain.includes(".edu.") || domain.includes(".k12.") || (domain.endsWith(".org") && /^\d+$/.test(local))) return "School"
  return !domain || PERSONAL.has(domain) ? "Personal" : "Work"
}

export function groupOf(account: AccountEntry): Group {
  const own = choices()[account.info.id]
  return GROUPS.includes(own) ? own : suggestedGroup(account.info.address)
}

export function setGroup(account: string, group: Group): void {
  choices()[account] = group
  try { localStorage.setItem(GROUP_KEY, JSON.stringify(chosen)) } catch { /* Private windows may refuse. */ }
}

/** A group is an inbox of its own. */
export const groupScope = (group: Group): string => "@group/" + group

export function groupFromScope(scope: string): Group | null {
  return GROUPS.find((group) => groupScope(group) === scope) ?? null
}

/** Short enough to sit beside a preview: “team@northstar”, or only the name of a personal address. */
export function accountLabel(address: string): string {
  const [local, domain] = address.split("@")
  if (!domain) return address
  if (PERSONAL.has(domain.toLowerCase())) return local
  const host = domain.split(".")
  if (host.length < 2) return address
  const shared = host.length > 2 && ["co", "com", "org", "net", "ac", "gov", "edu"].includes(host[host.length - 2])
  return `${local}@${host[host.length - (shared ? 3 : 2)]}`
}
