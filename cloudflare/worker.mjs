import { DurableObject } from "cloudflare:workers"
import { Passkeys, authPaths, digest, error, noStore, randomToken, validToken } from "./passkeys.mjs"

const lifetime = 30 * 24 * 60 * 60
const reads = new Set(["Directory", "View", "SearchMail", "DraftRows", "ReaderWithBodies",
  "RichBody", "GetDraft", "Attachment"])
const writes = new Set(["Hydrate", "CheckNow", "SubmitMail", "UndoMail", "BeginDraft",
  "SaveDraft", "SendDraft", "UndoSend", "DiscardDraft", "SetDefaultFrom", "AddSenderAlias",
  "RemoveSenderAlias"])

function cookie(token, age) {
  return { ...noStore, "set-cookie": `crypt_session=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}` }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.origin !== "https://" + env.RP_ID) return error(403, "Invalid server")
    const auth = authPaths.has(url.pathname)
    if (url.search || (!auth && !["/auth/logout", "/api/info", "/api/command", "/api/connect"].includes(url.pathname)))
      return error(404, "Not found")
    const post = auth || ["/auth/logout", "/api/command"].includes(url.pathname)
    if (request.method !== (post ? "POST" : "GET")) return error(405, "Method not allowed")
    const origin = request.headers.get("Origin")
    if ((post || origin || url.pathname === "/api/connect") && origin !== url.origin)
      return error(403, "Invalid origin")
    if (request.headers.get("Sec-Fetch-Site") === "cross-site") return error(403, "Invalid origin")
    if (!validToken(env.ENGINE_KEY) || env.ENGINE_KEY === env.ENROLLMENT_KEY)
      return error(503, "Server setup incomplete")
    if (auth) {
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
    this.passkeys = new Passkeys(this.sql, env)
    this.sql.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)")
  }

  async fetch(request) {
    const path = new URL(request.url).pathname
    const length = Number(request.headers.get("Content-Length"))
    if (request.method === "POST" && path !== "/auth/logout") {
      if (!/^application\/json(?:;|$)/i.test(request.headers.get("Content-Type") || "")) return error(415, "JSON required")
      if (!length || length > (authPaths.has(path) ? 65536 : 4 * 1024 * 1024)) return error(413, "Invalid body size")
    }
    if (authPaths.has(path)) {
      const body = await request.json().catch(() => null)
      if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "Invalid request")
      return this.passkeys.authenticate(request, path, body, () => this.createSession())
    }
    const token = request.headers.get("Cookie")?.match(/(?:^|;\s*)crypt_session=([\w-]{43})(?:;|$)/)?.[1]
    const id = token ? await digest(token) : ""
    if (path === "/auth/logout") {
      this.sql.exec("DELETE FROM sessions WHERE id = ?", id)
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

    // Rebuild each request. The device cannot pass headers, a URL or local admin commands to Crypt.
    let body, changed = false
    if (path === "/api/command") {
      const { command, key } = (await request.json().catch(() => null)) || {}
      const names = command && typeof command === "object" && !Array.isArray(command) ? Object.keys(command) : []
      const name = command === "Directory" ? command : names.length === 1 ? names[0] : null
      changed = writes.has(name)
      if (!reads.has(name) && !changed) return error(400, "Unsupported command")
      if (key !== undefined && (typeof key !== "string" || !/^[!-~]{1,64}$/.test(key))) return error(400, "Invalid request key")
      body = JSON.stringify({ command, key })
    }
    const offline = () => error(503, "Cannot reach the Mac running Pigeon")
    try {
      const result = await this.env.ENGINE.fetch("http://127.0.0.1:49789" + path, {
        method: request.method,
        redirect: "manual",
        headers: { Authorization: "Bearer " + this.env.ENGINE_KEY, "Content-Type": "application/json" },
        body,
      })
      if (result.status === 401 || result.status === 403 || result.status >= 500 ||
          !result.headers.get("Content-Type")?.includes("application/json")) return offline()
      if (!this.valid(id)) return error(401, "Sign in required")
      if (path === "/api/info") {
        const info = await result.json()
        if (info.protocol !== 1) return error(502, "Unsupported server version")
        return Response.json({ version: info.version, protocol: 1, local: false }, { headers: noStore })
      }
      if (changed && result.ok) this.refresh()
      return new Response(result.body, { status: result.status, headers: { ...noStore, "content-type": "application/json" } })
    } catch {
      return offline()
    }
  }

  async createSession() {
    const token = randomToken()
    const id = await digest(token)
    this.sql.exec("DELETE FROM sessions WHERE expires <= ?", Date.now())
    this.sql.exec("INSERT INTO sessions VALUES (?, ?)", id, Date.now() + lifetime * 1000)
    this.sql.exec("DELETE FROM sessions WHERE id IN (SELECT id FROM sessions ORDER BY expires DESC, rowid DESC LIMIT -1 OFFSET 32)")
    return Response.json({ ok: true }, { headers: cookie(token, lifetime) })
  }

  valid(id) {
    return this.sql.exec("SELECT 1 FROM sessions WHERE id = ? AND expires > ?", id, Date.now()).toArray().length === 1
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
    // IMAP and provider changes can also arrive while no client is writing.
    this.refresh()
    if (this.ctx.getWebSockets().length) await this.ctx.storage.setAlarm(Date.now() + 60000)
  }
}
