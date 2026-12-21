import { DurableObject } from "cloudflare:workers"
import { Passkeys, authPaths, digest, error, noStore, randomToken, validToken } from "./passkeys.mjs"

import { MailStore } from "./mail.mjs"
import { mailKey, open, seal, sessionKey } from "./vault.mjs"

const lifetime = 12 * 60 * 60
const reads = new Set(["Directory", "View", "SearchMail", "DraftRows", "ReaderWithBodies", "RichBody", "GetDraft", "Attachment"])
const writes = new Set(["CheckNow", "SubmitMail", "BeginDraft", "SaveDraft", "SendDraft", "DiscardDraft"])

function cookie(token, age) {
  return { ...noStore, "set-cookie": `crypt_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}` }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.origin !== "https://" + env.RP_ID) return error(403, "Invalid server")
    if (url.pathname === "/.well-known/apple-app-site-association" && request.method === "GET") {
      return Response.json({ webcredentials: { apps: ["7P5XQ4V7S5.com.sonjawohlgemuth.pigeon"] } })
    }
    const auth = authPaths.has(url.pathname)
    if (url.search || (!auth && !["/auth/logout", "/api/info", "/api/command", "/api/connect", "/api/accounts"].includes(url.pathname)))
      return error(404, "Not found")
    const post = auth || ["/auth/logout", "/api/command", "/api/accounts"].includes(url.pathname)
    if (request.method !== (post ? "POST" : "GET")) return error(405, "Method not allowed")
    const origin = request.headers.get("Origin")
    if ((post || origin || url.pathname === "/api/connect") && origin !== url.origin)
      return error(403, "Invalid origin")
    if (request.headers.get("Sec-Fetch-Site") === "cross-site") return error(403, "Invalid origin")
    if (!validToken(env.MAIL_KEY) || env.MAIL_KEY === env.ENROLLMENT_KEY)
      return error(503, "Server setup incomplete")
    if (auth || url.pathname === "/api/accounts") {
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
    this.busy = new Set()
    this.passkeys = new Passkeys(this.sql, env)
    this.sql.exec("CREATE TABLE IF NOT EXISTS unlocked (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, box TEXT NOT NULL)")
    this.sql.exec("CREATE TABLE IF NOT EXISTS vault_check (singleton INTEGER PRIMARY KEY CHECK(singleton=1), box TEXT NOT NULL)")
  }

  async fetch(request) {
    const path = new URL(request.url).pathname
    const length = Number(request.headers.get("Content-Length"))
    if (request.method === "POST" && path !== "/auth/logout") {
      if (!/^application\/json(?:;|$)/i.test(request.headers.get("Content-Type") || "")) return error(415, "JSON required")
      const limit = path === "/api/accounts" ? 2048 : authPaths.has(path) ? 65536 : 4 * 1024 * 1024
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
      this.sql.exec("DELETE FROM unlocked WHERE id = ?", id)
      for (const ws of this.ctx.getWebSockets(id || "none")) ws.close(4401, "Signed out")
      return new Response(null, { status: 204, headers: cookie("", 0) })
    }
    if (!this.valid(id)) return error(401, "Sign in required")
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

    if (path === "/api/info") {
      return Response.json({ version: "1.0", protocol: 1, local: false }, { headers: noStore })
    }
    const input = await request.json().catch(() => null)
    const row = this.sql.exec("SELECT box FROM unlocked WHERE id=? AND expires>?", id, Date.now()).toArray()[0]
    if (!row) return error(401, "Sign in required")
    const key = await sessionKey(token, this.env.MAIL_KEY, "session")
    const proof = await open(key, id, row.box).catch(() => null)
    if (!proof || !this.valid(id)) return error(401, "Sign in required")
    const mail = new MailStore(this.ctx.storage, await mailKey(proof), this.busy)
    if (path === "/api/accounts") {
      try {
        const result = await mail.add(input)
        if (result.ok) this.refresh()
        return result
      } catch {
        return error(503, "Pigeon couldn’t save the account. Try again.")
      }
    }
    const command = input?.command
    const names = command && typeof command === "object" && !Array.isArray(command) ? Object.keys(command) : []
    const name = command === "Directory" ? command : names.length === 1 ? names[0] : null
    if (!reads.has(name) && !writes.has(name)) return error(400, "Unsupported command")
    try {
      const answer = await mail.command(name, command[name])
      if (!this.valid(id)) return error(401, "Sign in required")
      if (name === "Directory") {
        this.ctx.waitUntil(mail.syncDue().then(changed => { if (changed) this.refresh() }))
      }
      if (writes.has(name) && !answer.fault) this.refresh()
      return Response.json(answer.fault ? answer : { answer }, { headers: noStore })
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
    this.sql.exec("DELETE FROM unlocked WHERE expires <= ?", Date.now())
    this.sql.exec("INSERT INTO unlocked VALUES (?, ?, ?)", id, Date.now() + lifetime * 1000, box)
    this.sql.exec("DELETE FROM unlocked WHERE id IN (SELECT id FROM unlocked ORDER BY expires DESC, rowid DESC LIMIT -1 OFFSET 32)")
    return Response.json({ ok: true }, { headers: cookie(token, lifetime) })
  }

  valid(id) {
    return this.sql.exec("SELECT 1 FROM unlocked WHERE id = ? AND expires > ?", id, Date.now()).toArray().length === 1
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
