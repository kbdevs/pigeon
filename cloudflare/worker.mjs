import { DurableObject } from "cloudflare:workers"
import { Passkeys, authPaths, digest, error, noStore, randomToken, validToken } from "./passkeys.mjs"

import { MailStore } from "./mail.mjs"
import { checkPrimary } from "./bulk.mjs"
import { fillGaps } from "./gaps.mjs"
import { mailKey, open, seal, sessionKey } from "./vault.mjs"
import { finishOutlook, startOutlook } from "./outlook.mjs"
import { imageResponse, pixelPath, recordLoad, tracking } from "./tracking.mjs"
import { iconResponse } from "./sender-icons.mjs"
import { historyRequest, runHistory } from "./history.mjs"
import { learn, overdue } from "./lessons.mjs"
import { fileSent } from "./sent.mjs"
const iconPath = /^\/api\/sender-icon\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/

// Browsers cap persistent cookies at 400 days. Renew on launch and inbox refresh.
const cookieAge = 400 * 24 * 60 * 60
const reads = new Set(["Directory", "View", "SearchMail", "DraftRows", "ReaderWithBodies", "RichBody", "GetDraft", "Attachment", "WriteDraft", "SortingRules", "UploadPart"])
const writes = new Set(["CheckNow", "SubmitMail", "ShowInInbox", "RemoveAccount", "SetName", "BeginDraft", "SaveDraft", "AttachFile", "SendDraft", "DiscardDraft", "LearnSorting"])

function cookie(token, age = cookieAge) {
  return { ...noStore, "set-cookie": `crypt_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}` }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (url.origin !== "https://" + env.RP_ID) return error(403, "Invalid server")
    if (url.pathname === "/.well-known/apple-app-site-association" && request.method === "GET") {
      return Response.json({ webcredentials: { apps: ["7P5XQ4V7S5.com.sonjawohlgemuth.pigeon"] } })
    }
    // Blank sandbox for a message whose reader opted into remote images.
    // The rest of the app retains its stricter, same-origin image policy.
    if (url.pathname === "/mail-images" && !url.search && request.method === "GET") {
      return new Response("<!doctype html><html><head></head><body></body></html>", { headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "Content-Security-Policy": "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
        "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      } })
    }
    // Strip all request metadata before the durable object sees an image load.
    if (pixelPath.test(url.pathname) && !url.search && ["GET", "HEAD"].includes(request.method)) {
      if (request.method === "GET") {
        ctx.waitUntil(env.INBOX.getByName("passkey-owner").fetch(new Request(url.href)).catch(() => {}))
      }
      return imageResponse()
    }
    const auth = authPaths.has(url.pathname)
    const tracked = url.pathname === "/api/tracking"
    if (url.search || (!auth && !iconPath.test(url.pathname) && !["/auth/logout", "/api/info", "/api/command", "/api/connect", "/api/accounts",
      "/api/tracking", "/api/category-history", "/api/file", "/api/outlook/start", "/api/outlook/finish"].includes(url.pathname)))
      return error(404, "Not found")
    const post = auth || (tracked && request.method === "POST") ||
      ["/auth/logout", "/api/command", "/api/accounts", "/api/category-history", "/api/file", "/api/outlook/start", "/api/outlook/finish"].includes(url.pathname)
    if (request.method !== (post ? "POST" : "GET")) return error(405, "Method not allowed")
    const origin = request.headers.get("Origin")
    if ((post || origin || url.pathname === "/api/connect") && origin !== url.origin)
      return error(403, "Invalid origin")
    if (request.headers.get("Sec-Fetch-Site") === "cross-site") return error(403, "Invalid origin")
    if (!validToken(env.MAIL_KEY) || env.MAIL_KEY === env.ENROLLMENT_KEY)
      return error(503, "Server setup incomplete")
    if (auth || url.pathname === "/api/accounts" || url.pathname.startsWith("/api/outlook/")) {
      const { success } = await env.LOGINS.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" })
      if (!success) return error(429, "Try again in a minute")
    }
    return env.INBOX.getByName("passkey-owner").fetch(request)
  },
}

export class Inbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    MailStore.init(this.sql)
    this.index = {}
    if (env.PIGEON_REPROCESS) {
      this.sql.exec("INSERT OR IGNORE INTO mail_reprocess VALUES(?, 'queued')", env.PIGEON_REPROCESS)
    }
    this.busy = new Set()
    this.sessions = new Map()
    this.passkeys = new Passkeys(this.sql, env)
    this.sql.exec("CREATE TABLE IF NOT EXISTS unlocked (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, box TEXT NOT NULL)")
    this.sql.exec("CREATE TABLE IF NOT EXISTS vault_check (singleton INTEGER PRIMARY KEY CHECK(singleton=1), box TEXT NOT NULL)")
  }

  async fetch(request) {
    const path = new URL(request.url).pathname
    const image = path.match(pixelPath)
    if (image) {
      await recordLoad(this.sql, this.env.MAIL_KEY, image[1])
      return new Response(null, { status: 204 })
    }
    const length = Number(request.headers.get("Content-Length"))
    if (request.method === "POST" && path !== "/auth/logout") {
      if (!/^application\/json(?:;|$)/i.test(request.headers.get("Content-Type") || "")) return error(415, "JSON required")
      const limit = ["/api/accounts", "/api/tracking", "/api/category-history", "/api/file"].includes(path) ? 2048 : path.startsWith("/api/outlook/") ? 16384 :
        authPaths.has(path) ? 65536 : 4 * 1024 * 1024
      if (!length || length > limit) return error(413, "Invalid body size")
    }
    if (authPaths.has(path)) {
      const body = await request.json().catch(() => null)
      if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "Invalid request")
      return this.passkeys.authenticate(request, path, body, proof => this.createSession(proof))
    }
    const token = request.headers.get("Cookie")?.match(/(?:^|;\s*)crypt_session=([\w-]{43})(?:;|$)/)?.[1]
    const id = token ? await digest(token) : ""
    if (path === "/auth/logout") {
      this.index = {}
      this.sessions.clear()
      this.sql.exec("DELETE FROM unlocked WHERE id = ?", id)
      for (const ws of this.ctx.getWebSockets(id || "none")) ws.close(4401, "Signed out")
      return new Response(null, { status: 204, headers: cookie("", 0) })
    }
    const row = this.session(id)
    if (!row) return error(401, "Sign in required")
    if (path === "/api/connect") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return error(426, "WebSocket required")
      if (this.ctx.getWebSockets(id).length >= 8) return error(429, "Too many windows")
      const [client, server] = Object.values(new WebSocketPair())
      this.ctx.acceptWebSocket(server, [id])
      server.send('{"type":"hello","protocol":1,"local":false}')
      server.send('{"type":"ready"}')
      if (!await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(Date.now() + 60000)
      return new Response(null, { status: 101, webSocket: client })
    }

    const input = request.method === "POST" ? await request.json().catch(() => null) : null
    const key = await sessionKey(token, this.env.MAIL_KEY, "session")
    const proof = await open(key, id, row.box).catch(() => null)
    if (!proof || !this.valid(id)) return error(401, "Sign in required")
    // Upgrade a live legacy session only when its device returns and unlocks it.
    if (row.expires) {
      this.sql.exec("UPDATE unlocked SET expires = 0 WHERE id = ?", id)
      this.sessions.clear()
    }
    if (path === "/api/info") {
      return Response.json({ version: "1.0", protocol: 1, local: false,
        outlook: !!(this.env.MICROSOFT_CLIENT_ID && this.env.MICROSOFT_CLIENT_SECRET) }, { headers: cookie(token) })
    }
    const vault = await mailKey(proof)
    const mail = new MailStore(this.ctx.storage, vault, this.busy, this.env, this.index)
    // For the date above a quote, when the app does not say where it is.
    mail.zone = request.cf?.timezone
    const run = () => runHistory(mail, () => this.valid(id), () => this.refresh())
    if (path === "/api/category-history") {
      try {
        return await historyRequest(mail, input, () => this.valid(id), () => this.ctx.waitUntil(run()))
      } catch { return error(503, "Pigeon couldn’t update mail sorting. Try again.") }
    }
    const icon = path.match(iconPath)
    if (icon) {
      const result = await iconResponse(await mail.get("message", icon[1]), request.headers.get("Accept") || "")
      return this.valid(id) ? result : error(401, "Sign in required")
    }
    if (path === "/api/tracking") {
      const result = await tracking(mail, request.method, input)
      return this.valid(id) ? result : error(401, "Sign in required")
    }
    // A file goes out while it comes in from the provider, so it never has to fit into memory.
    if (path === "/api/file") {
      const result = await mail.file(input ?? {}).catch(() => ({ fault: { reason: "Couldn’t load this file. Try again." } }))
      if (!this.valid(id)) return error(401, "Sign in required")
      return result instanceof Response ? result : Response.json(result, { status: 409, headers: noStore })
    }
    if (path === "/api/accounts") {
      try {
        const result = await mail.add(input, () => this.valid(id))
        if (result.ok) this.refresh()
        return result
      } catch {
        return error(503, "Pigeon couldn’t save the account. Try again.")
      }
    }
    if (path === "/api/outlook/start") {
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) return error(400, "Invalid request")
      return startOutlook({ env: this.env, passkeys: this.passkeys, id, token })
    }
    if (path === "/api/outlook/finish") {
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 2 ||
          typeof input.code !== "string" || typeof input.state !== "string")
        return error(400, "Invalid request")
      const result = await finishOutlook({ env: this.env, passkeys: this.passkeys, id, token, code: input.code,
        state: input.state, mail, valid: () => this.valid(id) })
      if (result.ok) this.refresh()
      return result
    }
    const command = input?.command
    const names = command && typeof command === "object" && !Array.isArray(command) ? Object.keys(command) : []
    const name = command === "Directory" ? command : names.length === 1 ? names[0] : null
    if (!reads.has(name) && !writes.has(name)) return error(400, "Unsupported command")
    try {
      const valid = () => this.valid(id)
      const work = mail.command(name, command[name], valid)
      // These take a while. They go on when the phone locks or the app closes.
      if (name === "LearnSorting" || name === "SubmitMail") this.ctx.waitUntil(work.catch(() => {}))
      const answer = await work
      if (name === "SendDraft" && !answer.fault) this.ctx.waitUntil(new Promise(done => setTimeout(done, 9000)).then(() => fileSent(mail, valid)).catch(() => {}))
      if (name === "CheckNow") await mail.sortPending(valid, true)
      if (!this.valid(id)) return error(401, "Sign in required")
      if (name === "Directory" || name === "CheckNow") {
        this.ctx.waitUntil((async () => {
          // A free Worker may send 50 requests at a time. A lesson needs most of them, so it gets a round of its own.
          if (await overdue(mail).catch(() => false)) {
            await learn(mail, valid)
            return this.refresh()
          }
          // Show new mail as soon as its account answers. It should not wait for the slowest one.
          if (name === "Directory") await mail.syncDue(false, () => this.refresh())
          // Before the sorter looks, so it sees more than a subject
          if (await fillGaps(mail, valid).catch(() => false)) this.refresh()
          if (await mail.sortPending(valid)) this.refresh()
          // The next round files what this finds. A failure here must not hold up anything else.
          if (await checkPrimary(mail, valid).catch(() => false)) this.refresh()
          await fileSent(mail, valid).catch(() => {})
          await run()
        })())
      }
      if (writes.has(name) && !answer.fault) this.refresh()
      return Response.json(answer.fault ? answer : { answer }, { headers: name === "Directory" ? cookie(token) : noStore })
    } catch {
      return error(400, "Pigeon couldn’t process that request.")
    }
  }

  async createSession(proof) {
    if (!validToken(proof)) return error(403, "Use a passkey that supports encrypted mail.")
    const vault = await mailKey(proof)
    const check = await seal(vault, "check", "Pigeon")
    this.sql.exec("INSERT OR IGNORE INTO vault_check VALUES (1,?)", check)
    const existing = this.sql.exec("SELECT box FROM vault_check").one().box
    if (await open(vault, "check", existing).catch(() => null) !== "Pigeon")
      return error(403, "Use the passkey that encrypted this mailbox.")
    const token = randomToken()
    const id = await digest(token)
    const box = await seal(await sessionKey(token, this.env.MAIL_KEY, "session"), id, proof)
    this.sessions.clear()
    this.sql.exec("DELETE FROM unlocked WHERE expires <> 0 AND expires <= ?", Date.now())
    this.sql.exec("INSERT INTO unlocked (id, expires, box) VALUES (?, 0, ?)", id, box)
    this.sql.exec("DELETE FROM unlocked WHERE id IN (SELECT id FROM unlocked ORDER BY rowid DESC LIMIT -1 OFFSET 32)")
    return Response.json({ ok: true }, { headers: cookie(token) })
  }

  session(id) {
    // Zero means the device stays signed in until revocation. Honor old deadlines.
    // Only this object can end a session, so remember the ones it has already read.
    let row = this.sessions.get(id)
    if (!row) {
      row = this.sql.exec("SELECT box, expires FROM unlocked WHERE id = ?", id).toArray()[0]
      if (row) this.sessions.set(id, row)
    }
    return row && (row.expires === 0 || row.expires > Date.now()) ? row : undefined
  }

  valid(id) {
    return !!this.session(id)
  }

  // Sockets send refresh notices only. All mail reads and writes require a live session over HTTPS.
  webSocketMessage(ws) { ws.close(1008, "Use HTTPS for mail commands") }

  refresh() {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue
      const [id] = this.ctx.getTags(ws)
      if (this.valid(id)) ws.send('{"type":"refresh_required","missed":0}')
      else ws.close(4401, "Sign in required")
    }
  }

  async alarm() {
    // Wake connected clients. Only an authenticated client can unlock the mailbox.
    this.refresh()
    if (this.ctx.getWebSockets().length) await this.ctx.storage.setAlarm(Date.now() + 60000)
  }
}
