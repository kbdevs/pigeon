import test from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { finishOutlook, refreshOutlook, startOutlook } from "./outlook.mjs"

const token = () => randomBytes(32).toString("base64url")
if (!Uint8Array.prototype.toBase64) Object.defineProperty(Uint8Array.prototype, "toBase64", {
  value() { return Buffer.from(this).toString("base64url") },
})
if (!Uint8Array.fromBase64) Uint8Array.fromBase64 = value => new Uint8Array(Buffer.from(value, "base64url"))
const env = { RP_ID: "pigeon.example.test", MAIL_KEY: token(), MICROSOFT_CLIENT_ID: "client-id",
  MICROSOFT_CLIENT_SECRET: "client-secret" }
const response = (body, status = 200) => new Response(JSON.stringify(body), { status })

class Pending {
  rows = new Map()
  async issue(kind, value, seconds, binding) { this.rows.set(value, { kind, binding, expires: Date.now() + seconds * 1000 }) }
  async consume(kind, value) {
    const row = this.rows.get(value)
    this.rows.delete(value)
    return row?.kind === kind && row.expires > Date.now() ? { binding: row.binding } : null
  }
}

test("start returns the fixed Microsoft URL with S256 and a session-bound encrypted verifier", async () => {
  const passkeys = new Pending(), session = token()
  const result = await startOutlook({ env, passkeys, id: "session-id", token: session })
  const body = await result.json()
  const { url } = body
  const authorize = new URL(url)
  assert.equal(authorize.origin + authorize.pathname, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize")
  assert.equal(authorize.searchParams.get("redirect_uri"), "https://pigeon.example.test/")
  assert.equal(authorize.searchParams.get("response_mode"), "fragment")
  assert.equal(authorize.searchParams.get("scope"), "offline_access User.Read Mail.ReadWrite Mail.Send")
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256")
  assert.equal(authorize.searchParams.get("state").length, 43)
  assert.equal(JSON.parse(passkeys.rows.get(authorize.searchParams.get("state")).binding).id, "session-id")
  assert.deepEqual(Object.keys(body), ["url"])
})

test("finish rejects a wrong session and consumes state so replay fails", async () => {
  const passkeys = new Pending(), session = token()
  const { url } = await (await startOutlook({ env, passkeys, id: "first", token: session })).json()
  const state = new URL(url).searchParams.get("state")
  const args = { env, passkeys, id: "other", token: session, code: "code", state, mail: {}, valid: () => true }
  assert.equal((await finishOutlook({ ...args, state: token() })).status, 400)
  assert.equal((await finishOutlook(args)).status, 409)
  assert.equal((await finishOutlook({ ...args, id: "first" })).status, 400)
})

test("finish verifies identity and mailbox, stores tokens, and returns no token data", async t => {
  const originalFetch = globalThis.fetch
  const passkeys = new Pending(), session = token(), calls = []
  t.after(() => { globalThis.fetch = originalFetch })
  const { url } = await (await startOutlook({ env, passkeys, id: "session-id", token: session })).json()
  const state = new URL(url).searchParams.get("state")
  let saved
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init })
    if (String(input).endsWith("/token")) return response({ access_token: "access-secret", refresh_token: "refresh-secret", expires_in: 3600 })
    if (String(input).includes("/me?")) return response({ id: "ms-id", mail: "me@example.test" })
    if (String(input).includes("/mailFolders/inbox")) return response({ id: "inbox" })
    throw new Error("unexpected request")
  }
  const result = await finishOutlook({ env, passkeys, id: "session-id", token: session, code: "code", state,
    mail: { async addOutlook(account, tokens, valid) {
      assert.equal(valid(), true)
      saved = { account, tokens }
      return response({ ok: true, accessToken: "access-secret", refreshToken: "refresh-secret" })
    } }, valid: () => true })
  assert.equal(result.status, 200)
  const output = await result.json()
  assert.deepEqual(output, { ok: true })
  assert.deepEqual(saved, { account: { msID: "ms-id", address: "me@example.test" },
    tokens: { accessToken: "access-secret", refreshToken: "refresh-secret", expires: saved.tokens.expires } })
  assert.ok(saved.tokens.expires > Date.now())
  assert.equal(calls.length, 3)
  assert.equal(new URLSearchParams(calls[0].init.body).get("code_verifier").length, 43)
  assert.ok(calls.every(call => call.init.signal))
  assert.equal(JSON.stringify(output).includes("secret"), false)
})

test("disabled setup and rotating token refresh stay offline", async t => {
  const disabled = await startOutlook({ env: { ...env, MICROSOFT_CLIENT_SECRET: "" }, passkeys: new Pending(), id: "id", token: token() })
  assert.equal(disabled.status, 503)
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  let form
  globalThis.fetch = async (_url, init) => { form = new URLSearchParams(init.body); return response({
    access_token: "new-access", refresh_token: "rotated-refresh", expires_in: 7200,
  }) }
  const result = await refreshOutlook(env, "old-refresh")
  assert.equal(form.get("refresh_token"), "old-refresh")
  assert.equal(result.accessToken, "new-access")
  assert.equal(result.refreshToken, "rotated-refresh")
  assert.ok(result.expires > Date.now() + 7000_000)
})
