import type { ConvKey, ServerInfo, TrackedMessage } from "./types"
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/browser"

export class AuthError extends Error {
  constructor() {
    super("Sign in required")
    this.name = "AuthError"
  }
}

export class CommandFault extends Error {
  readonly fault: unknown
  constructor(fault: unknown) {
    super(typeof fault === "string" ? fault : JSON.stringify(fault))
    this.name = "CommandFault"
    this.fault = fault
  }
}

let onUnauthorized: (() => void) | null = null

export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn
}

export type HistoryState = {
  state: "idle" | "estimated" | "running" | "completed" | "cancelled"
  id: string
  since: string
  total: number
  done: number
  failed: number
  estimatedUSD: number
  unavailable: number
  primaryOnly?: boolean
}

export async function historyRequest(body: { action: "status" } | { action: "estimate" | "estimate-primary"; since: string } | { action: "start" | "start-primary" | "cancel"; id: string }): Promise<HistoryState> {
  const result = await authPost<HistoryState>("/api/category-history", body)
  if (!result || typeof result.state !== "string") throw new Error("Couldn’t load mail sorting. Try again.")
  return result
}

export async function fetchInfo(): Promise<ServerInfo> {
  const res = await fetch("/api/info", {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  })
  if (res.status === 401) {
    onUnauthorized?.()
    throw new AuthError()
  }
  if (res.status === 503) throw new Error("Pigeon is temporarily unavailable.")
  if (!res.ok) throw new Error(`Server returned ${res.status}`)
  const info = (await res.json()) as ServerInfo
  if (info.protocol !== 1) throw new Error("This server needs a different version of Pigeon.")
  return info
}

async function authPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  })
  if (res.status === 401) {
    onUnauthorized?.()
    throw new AuthError()
  }
  const result = (await res.json().catch(() => null)) as { error?: string } | T | null
  const message =
    result && typeof result === "object" && "error" in result && typeof result.error === "string"
      ? result.error
      : `Request failed (${res.status}).`
  if (!res.ok) throw new Error(message)
  return result as T
}

export function authenticationOptions(native?: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return authPost("/auth/options", native ? { native } : {})
}

export function verifyAuthentication(response: AuthenticationResponseJSON, vault: string): Promise<{ code?: string }> {
  return authPost("/auth/verify", { response, vault })
}

export async function registrationOptions(ticket: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const options = await authPost<PublicKeyCredentialCreationOptionsJSON>("/auth/register/options", { ticket })
  return { ...options, extensions: { ...options.extensions, prf: {} } as PublicKeyCredentialCreationOptionsJSON["extensions"] }
}

export function verifyRegistration(response: RegistrationResponseJSON): Promise<void> {
  return authPost("/auth/register/verify", { response })
}

export async function logout(): Promise<void> {
  const res = await fetch("/auth/logout", { method: "POST", credentials: "same-origin" })
  if (!res.ok && res.status !== 401) throw new Error("Couldn’t sign out.")
}

export async function vaultProof(response: AuthenticationResponseJSON): Promise<string> {
  const extensions = response.clientExtensionResults as typeof response.clientExtensionResults & {
    prf?: { results?: { first?: ArrayBuffer } }
  }
  const first = extensions.prf?.results?.first
  if (!(first instanceof ArrayBuffer) || first.byteLength !== 32) {
    throw new Error("This device couldn’t unlock your mail. Use the same passkey in a browser and password manager that support WebAuthn PRF.")
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", first))
  let binary = ""
  for (const byte of digest) binary += String.fromCharCode(byte)
  delete extensions.prf
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export async function addAccount(account: {
  provider: "gmail" | "icloud" | "yahoo" | "fastmail" | "aol" | "zoho"
  address: string
  password: string
  alias?: string
}): Promise<{ updated: boolean }> {
  let res: Response
  try {
    res = await fetch("/api/accounts", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(account),
    })
  } catch {
    throw new Error("Couldn’t reach Pigeon. Check your connection and try again.")
  }
  const result = (await res.json().catch(() => null)) as { ok?: boolean; updated?: boolean; error?: string } | null
  if (res.status === 401) {
    onUnauthorized?.()
    throw new AuthError()
  }
  if (!res.ok || result?.ok !== true) {
    throw new Error(
      typeof result?.error === "string" ? result.error : "Pigeon couldn’t add this account. Check the details and try again.",
    )
  }
  return { updated: result.updated === true }
}

/** A file of a message, however large it is. `progress` hears how many bytes are here. */
export async function fetchFile(key: ConvKey, part: string, progress: (bytes: number) => void): Promise<Blob> {
  const res = await fetch("/api/file", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, part }),
  })
  if (res.status === 401) {
    onUnauthorized?.()
    throw new AuthError()
  }
  // Files come as bytes. JSON says why there is none.
  if (!res.ok || !res.body || res.headers.get("Content-Type")?.startsWith("application/json")) {
    const answer = (await res.json().catch(() => null)) as { fault?: unknown } | null
    throw answer?.fault ? new CommandFault(answer.fault) : new Error(`Request failed (${res.status})`)
  }
  const reader = res.body.getReader(), pieces: Uint8Array<ArrayBuffer>[] = []
  for (let bytes = 0; ; ) {
    const { value, done } = await reader.read()
    if (done) return new Blob(pieces)
    pieces.push(value)
    progress((bytes += value.length))
  }
}

export function startOutlookConnection(): Promise<{ url: string }> {
  return authPost("/api/outlook/start", {})
}

export function finishOutlookConnection(code: string, state: string): Promise<void> {
  return authPost("/api/outlook/finish", { code, state })
}

export async function fetchTracking(): Promise<TrackedMessage[]> {
  const res = await fetch("/api/tracking", {
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
  })
  if (res.status === 401) {
    onUnauthorized?.()
    throw new AuthError()
  }
  const result = await res.json().catch(() => null)
  if (!res.ok || !Array.isArray(result?.items)) throw new Error("Couldn’t load tracked mail.")
  return result.items
}

export async function stopTracking(id: string): Promise<void> {
  const result = await authPost<{ ok: boolean }>("/api/tracking", { id })
  if (result?.ok !== true) throw new Error("Couldn’t stop tracking.")
}

const CHANGES = new Set(["SubmitMail", "ShowInInbox", "RemoveAccount", "SetName", "BeginDraft", "SaveDraft", "AttachFile", "SendDraft", "DiscardDraft", "LearnSorting"])
let changing = 0

/** Waits until the server has answered every change, and the ones that follow from those answers. */
export async function settled(): Promise<void> {
  do await new Promise((done) => window.setTimeout(done, 40))
  while (changing > 0)
}

/** `keepalive` lets a request finish after the page is gone. */
export async function cmd<T = unknown>(command: unknown, options: { keepalive?: boolean; signal?: AbortSignal } = {}): Promise<T> {
  const change = command !== null && typeof command === "object" && CHANGES.has(Object.keys(command)[0])
  if (change) changing++
  try {
    return await ask<T>(command, options)
  } finally {
    if (change) changing--
  }
}

async function ask<T>(command: unknown, options: { keepalive?: boolean; signal?: AbortSignal }): Promise<T> {
  const res = await fetch("/api/command", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ command }),
    ...options,
  })
  if (res.status === 401) {
    onUnauthorized?.()
    throw new AuthError()
  }
  let body: { answer?: T; fault?: unknown } | null = null
  try {
    body = (await res.json()) as { answer?: T; fault?: unknown }
  } catch {
    if (!res.ok) throw new Error(`Request failed (${res.status})`)
    throw new Error("Invalid response from server")
  }
  if (body && "fault" in body) {
    throw new CommandFault(body.fault)
  }
  if (!res.ok || !body || !("answer" in body)) {
    throw new Error(`Request failed (${res.status})`)
  }
  return body.answer as T
}

export interface SocketHandle {
  close: () => void
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000]

export function connectSocket(handlers: {
  onRefresh: () => void
  onStatus: (offline: boolean) => void
  onUnauthorized?: () => void
}): SocketHandle {
  let ws: WebSocket | null = null
  let closed = false
  let attempt = 0
  let seenHello = false
  let timer: number | null = null

  function clearTimer(): void {
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
  }

  function schedule(): void {
    if (closed) return
    clearTimer()
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]
    attempt += 1
    timer = window.setTimeout(open, delay)
  }

  // A hidden tab would wake the server every minute for nobody. Let go after a minute, and return on sight.
  let parking: number | null = null
  let parked = false

  function onVisibility(): void {
    if (parking !== null) window.clearTimeout(parking)
    parking = null
    if (document.visibilityState === "hidden") {
      parking = window.setTimeout(() => {
        parked = true
        clearTimer()
        ws?.close()
      }, 60_000)
    } else if (parked) {
      parked = false
      attempt = 0
      open()
    }
  }
  document.addEventListener("visibilitychange", onVisibility)

  function open(): void {
    if (closed || parked) return
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
    const url = `${proto}//${window.location.host}/api/connect`
    let socket: WebSocket
    try {
      socket = new WebSocket(url)
    } catch {
      handlers.onStatus(true)
      schedule()
      return
    }
    ws = socket

    socket.addEventListener("open", () => {
      attempt = 0
      handlers.onStatus(false)
    })

    socket.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return
      let frame: { type?: string; notice?: unknown; change?: unknown } | null = null
      try {
        frame = JSON.parse(ev.data) as { type?: string; notice?: unknown; change?: unknown }
      } catch {
        return
      }
      if (!frame) return
      if (frame.type === "hello") {
        if (seenHello) handlers.onRefresh()
        seenHello = true
      } else if (
        frame.type === "refresh_required" ||
        frame.type === "notice" ||
        frame.type === "outgoing" ||
        frame.type === "draft"
      ) {
        handlers.onRefresh()
      } else if (frame.type === "stopped") {
        handlers.onStatus(true)
      }
    })

    socket.addEventListener("close", (ev) => {
      if (ws === socket) ws = null
      if (closed || parked) return
      if (ev.code === 1008 || ev.code === 4401) {
        handlers.onUnauthorized?.()
        return
      }
      handlers.onStatus(true)
      schedule()
    })

    socket.addEventListener("error", () => {
      // close event handles reconnect
    })
  }

  open()

  return {
    close() {
      closed = true
      document.removeEventListener("visibilitychange", onVisibility)
      if (parking !== null) window.clearTimeout(parking)
      clearTimer()
      if (ws) {
        try {
          ws.close()
        } catch {
          // ignore
        }
        ws = null
      }
    },
  }
}
