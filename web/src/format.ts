import type { ViewClock } from "./types"

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

function shiftedParts(ms: number, clock: ViewClock | null): {
  year: number
  month: number
  day: number
  weekday: number
  hour: number
  minute: number
} {
  // The Worker runs on UTC. Display its timestamps in the device’s time zone.
  if (clock && clock.zone !== "UTC") {
    const d = new Date(ms + clock.offset_s * 1000)
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth(),
      day: d.getUTCDate(),
      weekday: d.getUTCDay(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
    }
  }
  const d = new Date(ms)
  return {
    year: d.getFullYear(),
    month: d.getMonth(),
    day: d.getDate(),
    weekday: d.getDay(),
    hour: d.getHours(),
    minute: d.getMinutes(),
  }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function fmtClockTime(hour: number, minute: number, hour12: boolean): string {
  if (!hour12) return `${pad2(hour)}:${pad2(minute)}`
  const h = hour % 12 || 12
  return `${h}:${pad2(minute)} ${hour >= 12 ? "PM" : "AM"}`
}

/** A code in the groups people read it in: "482 913". */
export function spacedCode(code: string): string {
  if (!/^\d{6,}$/.test(code)) return code
  const half = code.length === 8 ? 4 : 3
  return `${code.slice(0, half)} ${code.slice(half)}`
}

type Parts = ReturnType<typeof shiftedParts>

const dayNumber = (p: Parts) => Math.round(Date.UTC(p.year, p.month, p.day) / 86_400_000)

/** `under` a title such as “Yesterday”, a row only adds what is missing. */
export function fmtRowTime(ms: number, clock: ViewClock | null, under = false): string {
  if (!ms) return ""
  const p = shiftedParts(ms, clock), n = shiftedParts(clock ? clock.now_ms : Date.now(), clock), days = dayNumber(n) - dayNumber(p)
  if (days <= 0) return fmtClockTime(p.hour, p.minute, clock ? clock.hour12 : true)
  if (days === 1) return under ? fmtClockTime(p.hour, p.minute, clock ? clock.hour12 : true) : "Yesterday"
  if (days < 7) return WEEKDAYS[p.weekday]
  return `${MONTHS[p.month]} ${p.day}${p.year === n.year ? "" : `, ${p.year}`}`
}

export function fmtMessageDate(ms: number, clock: ViewClock | null): string {
  if (!ms) return ""
  const p = shiftedParts(ms, clock), n = shiftedParts(clock ? clock.now_ms : Date.now(), clock), days = dayNumber(n) - dayNumber(p)
  const time = fmtClockTime(p.hour, p.minute, clock ? clock.hour12 : true)
  if (days <= 0) return time
  if (days === 1) return `Yesterday, ${time}`
  if (days < 7) return `${WEEKDAYS[p.weekday]}, ${time}`
  return `${MONTHS[p.month]} ${p.day}${p.year === n.year ? "" : `, ${p.year}`}, ${time}`
}

export function fmtFullDate(ms: number, clock: ViewClock | null): string {
  if (!ms) return ""
  const p = shiftedParts(ms, clock)
  return `${WEEKDAYS[p.weekday]}, ${MONTHS[p.month]} ${p.day}, ${p.year} at ${fmtClockTime(p.hour, p.minute, clock ? clock.hour12 : true)}`
}

export function fmtCount(n: number): string {
  return n.toLocaleString("en-US")
}

export function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatFault(fault: unknown): string {
  if (!fault) return "Something went wrong."
  if (fault instanceof Error) return fault.message
  if (typeof fault === "string") {
    switch (fault) {
      case "Stale":
        return "Mail changed — try again."
      case "Invalid":
        return "That request wasn't accepted."
      case "NotFound":
        return "That item is no longer available."
      case "Offline":
        return "Server is offline."
      case "Unauthorized":
        return "Sign in again."
      case "Full":
      case "Busy":
        return "Server is busy — try again."
      case "ReadOnly":
        return "This mailbox is read-only."
      default:
        return fault
    }
  }
  if (typeof fault === "object") {
    const obj = fault as Record<string, unknown>
    if (typeof obj.reason === "string" && obj.reason) return obj.reason
    if (typeof obj.message === "string" && obj.message) return obj.message
    if (typeof obj.kind === "string") return formatFault(obj.kind)
    const entries = Object.entries(obj)
    if (entries.length === 1) {
      const [k, v] = entries[0]
      if (typeof v === "string" && v) return v
      return formatFault(k)
    }
  }
  return "Something went wrong."
}

export function isStaleFault(fault: unknown): boolean {
  if (fault === "Stale") return true
  if (fault && typeof fault === "object") {
    const o = fault as Record<string, unknown>
    return o.kind === "Stale" || "Stale" in o
  }
  return false
}
