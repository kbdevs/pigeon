import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { build } from "esbuild"
import { encodeCBOR } from "@levischuck/tiny-cbor"

const origin = "https://pigeon.example"
const secret = () => randomBytes(32).toString("base64url")
const bytes = value => Buffer.from(value)
const b64 = value => bytes(value).toString("base64url")

function clientData(type, challenge) {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
}

function authData(rpId, flags, counter, credential) {
  const prefix = Buffer.alloc(37)
  createHash("sha256").update(rpId).digest().copy(prefix, 0)
  prefix[32] = flags
  prefix.writeUInt32BE(counter, 33)
  return credential ? Buffer.concat([prefix, Buffer.alloc(16), Buffer.from([credential.id.length >> 8, credential.id.length & 255]), credential.id, credential.cose]) : prefix
}

function coseKey(publicKey) {
  const { x, y } = publicKey.export({ format: "jwk" })
  return encodeCBOR(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, "base64url")], [-3, Buffer.from(y, "base64url")]]))
}

function authenticator() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const id = randomBytes(32)
  const credential = { id, cose: coseKey(publicKey), privateKey }
  let counter = 0
  return {
    registration(options) {
      const data = authData("pigeon.example", 0x45, 0, credential)
      const attestationObject = encodeCBOR(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", data]]))
      const client = clientData("webauthn.create", options.challenge)
      return { id: b64(id), rawId: b64(id), type: "public-key", response: {
        clientDataJSON: b64(client), attestationObject: b64(attestationObject), transports: ["internal"],
      }, clientExtensionResults: {}, authenticatorAttachment: "platform" }
    },
    assertion(options) {
      const client = clientData("webauthn.get", options.challenge)
      const data = authData("pigeon.example", 0x05, ++counter)
      const signature = sign("sha256", Buffer.concat([data, createHash("sha256").update(client).digest()]), privateKey)
      return { id: b64(id), rawId: b64(id), type: "public-key", response: {
        clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(signature), userHandle: null,
      }, clientExtensionResults: {}, authenticatorAttachment: "platform" }
    },
  }
}

function cookie(response) {
  const set = response.headers.get("Set-Cookie")
  assert.match(set || "", /Secure; HttpOnly; SameSite=Strict/)
  return set.split(";")[0]
}

const mailPlugin = {
  name: "local-mail-fixtures",
  setup(esbuild) {
    esbuild.onResolve({ filter: /^\.\/(?:imap|smtp)\.mjs$/ }, args => ({ path: args.path, namespace: "mail-fixture" }))
    esbuild.onLoad({ filter: /.*/, namespace: "mail-fixture" }, args => ({
      loader: "js",
      contents: args.path === "./imap.mjs" ? `
        export async function verifyImap(account) {
          if (account.address === "declined@example.com") throw new Error("fixture sign-in rejected")
        }
        export async function fetchInbox(account) {
          const first = account.address === "first@example.com"
          const sender = first ? "Avery Example <avery@example.net>" : "Blair Example <blair@example.net>"
          const subject = first ? "First synthetic message" : "Second synthetic message"
          const body = first ? "This is the readable first test message." : "This is the readable second test message."
          const raw = "From: " + sender + "\\r\\nTo: " + account.address + "\\r\\nDate: Tue, 10 Dec 2024 12:00:00 +0000\\r\\nMessage-ID: <" + (first ? "first" : "second") + "@example.net>\\r\\nSubject: " + subject + "\\r\\nMIME-Version: 1.0\\r\\nContent-Type: text/plain; charset=UTF-8\\r\\nContent-Transfer-Encoding: 8bit\\r\\n\\r\\n" + body + "\\r\\n"
          return { uidValidity: "9001", messages: [{ uid: first ? 1 : 2, unseen: true, starred: false, raw }] }
        }
        export async function updateFlags() {}
      ` : `
        export async function verifySmtp(account) {
          if (account.address === "declined@example.com") throw new Error("fixture sign-in rejected")
        }
        let rejectedRetry = false
        export async function sendSmtp(account, draft) {
          if (draft.fields.to.includes("retry@example.invalid") && !rejectedRetry) {
            rejectedRetry = true
            throw new Error("fixture send rejected")
          }
        }
      `,
    }))
  },
}

test("passkeys, local mail accounts and shared mailbox sessions", { timeout: 20000 }, async t => {
  const ENROLLMENT_KEY = secret(), MAIL_KEY = secret(), vault = secret()
  assert.equal(MAIL_KEY.length, 43)
  const bundle = await build({
    entryPoints: ["worker.mjs"], bundle: true, write: false, format: "esm", platform: "browser",
    external: ["cloudflare:workers"], target: "es2022", plugins: [mailPlugin],
  })
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    // Inspect storage only in this test bundle, never via a deployed route.
    script: bundle.outputFiles[0].text.replace("async fetch(request) {", 'async fetch(request) { if (new URL(request.url).pathname === "/api/info" && request.headers.get("x-test-db")) return Response.json(["vault","unlocked","pending"].flatMap(t=>this.sql.exec("SELECT * FROM "+t).toArray()))'),
    compatibilityDate: "2026-12-01",
    bindings: { RP_ID: "pigeon.example", ENROLLMENT_KEY, MAIL_KEY },
    durableObjects: { INBOX: { className: "Inbox", useSQLite: true } },
    ratelimits: { LOGINS: { namespace_id: "49789", simple: { limit: 100, period: 60 } } },
  }))

  t.after(() => worker.dispose())
  const call = (path, session = "", body, headers) => worker.dispatchFetch(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Origin: origin, Cookie: session, "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  assert.equal((await call("/api/info")).status, 401)
  const association = await call("/.well-known/apple-app-site-association")
  assert.deepEqual((await association.json()).webcredentials.apps, ["7P5XQ4V7S5.com.sonjawohlgemuth.pigeon"])
  const firstInput = { provider: "gmail", address: "first@example.com", password: "first example only" }
  assert.equal((await call("/api/accounts", "", firstInput)).status, 401)
  assert.equal((await call("/auth/login", "", {})).status, 404)
  assert.equal((await call("/auth/enroll-ticket", "", {})).status, 403)
  assert.equal((await call("/auth/options", "", {})).status, 409)
  const ticketResponse = await call("/auth/enroll-ticket", "", {}, { Authorization: `Bearer ${ENROLLMENT_KEY}` })
  assert.equal(ticketResponse.status, 200, await ticketResponse.clone().text())
  const { ticket } = await ticketResponse.json()
  assert.ok(ticket)
  const device = authenticator()
  const registrationOptionsResponse = await call("/auth/register/options", "", { ticket })
  assert.equal(registrationOptionsResponse.status, 200, await registrationOptionsResponse.clone().text())
  const registrationOptions = await registrationOptionsResponse.json()
  assert.equal(registrationOptions.rp.id, "pigeon.example")
  assert.equal(registrationOptions.authenticatorSelection.userVerification, "required")
  assert.equal(registrationOptions.authenticatorSelection.residentKey, "required")
  assert.equal((await call("/auth/register/options", "", { ticket })).status, 403)
  const registrationResponse = await call("/auth/register/verify", "", { response: device.registration(registrationOptions) })
  assert.equal(registrationResponse.status, 200, await registrationResponse.text())
  assert.equal(registrationResponse.headers.has("Set-Cookie"), false)
  assert.notEqual((await call("/auth/enroll-ticket", "", {}, { Authorization: `Bearer ${ENROLLMENT_KEY}` })).status, 200)

  const authOptionsResponse = await call("/auth/options", "", {})
  assert.equal(authOptionsResponse.status, 200, await authOptionsResponse.clone().text())
  const unknownDevice = authenticator()
  const rejected = await call("/auth/verify", "", { vault, response: unknownDevice.assertion(await authOptionsResponse.json()) })
  assert.notEqual(rejected.status, 200)
  const validOptions = await (await call("/auth/options", "", {})).json()
  assert.equal(validOptions.userVerification, "required")
  const firstResponse = await call("/auth/verify", "", { vault, response: device.assertion(validOptions) })
  assert.equal(firstResponse.status, 200, await firstResponse.clone().text())
  const first = cookie(firstResponse)
  const secondOptions = await (await call("/auth/options", "", {})).json()
  const secondResponse = await call("/auth/verify", "", { vault, response: device.assertion(secondOptions) })
  assert.equal(secondResponse.status, 200, await secondResponse.clone().text())
  const second = cookie(secondResponse)
  assert.notEqual(first, second)

  const verifier = secret()
  const native = createHash("sha256").update(verifier).digest("base64url")
  assert.equal(native.length, 43)
  const nativeOptionsResponse = await call("/auth/options", "", { native })
  assert.equal(nativeOptionsResponse.status, 200, await nativeOptionsResponse.clone().text())
  const nativeVerify = await call("/auth/verify", "", { vault, response: device.assertion(await nativeOptionsResponse.json()) })
  assert.equal(nativeVerify.status, 200, await nativeVerify.clone().text())
  assert.equal(nativeVerify.headers.has("Set-Cookie"), false)
  const { code } = await nativeVerify.json()
  const exchange = await call("/auth/exchange", "", { code, verifier })
  assert.equal(exchange.status, 200, await exchange.clone().text())
  const nativeSession = cookie(exchange)

  const wrongVerifier = secret()
  const wrongNative = createHash("sha256").update(wrongVerifier).digest("base64url")
  const wrongOptions = await (await call("/auth/options", "", { native: wrongNative })).json()
  const wrongVerify = await call("/auth/verify", "", { vault, response: device.assertion(wrongOptions) })
  assert.equal(wrongVerify.status, 200, await wrongVerify.clone().text())
  const { code: wrongCode } = await wrongVerify.json()
  assert.notEqual((await call("/auth/exchange", "", { code: wrongCode, verifier: secret() })).status, 200)
  assert.notEqual((await call("/auth/exchange", "", { code: wrongCode, verifier: wrongVerifier })).status, 200)

  assert.equal((await call("/api/accounts", first, firstInput, { Origin: "https://elsewhere.example" })).status, 403)
  assert.equal((await call("/api/accounts", first, { ...firstInput, host: "example.org" })).status, 400)
  assert.equal((await call("/api/accounts", first, { ...firstInput, provider: "unknown" })).status, 400)
  assert.equal((await call("/api/accounts", first, { ...firstInput, password: "" })).status, 400)
  assert.equal((await call("/api/command", first, { command: { PigeonAddAccount: firstInput } })).status, 400)
  const failed = await call("/api/accounts", first, { ...firstInput, address: "declined@example.com" })
  assert.equal(failed.status, 422)
  assert.doesNotMatch(await failed.text(), /first example only/)

  const add = async input => {
    const response = await call("/api/accounts", first, input)
    assert.equal(response.status, 200, await response.clone().text())
    assert.equal(response.headers.get("Cache-Control"), "no-store")
    assert.deepEqual(await response.json(), { ok: true })
  }
  await add(firstInput)
  assert.equal((await call("/api/accounts", second, { ...firstInput, address: "FIRST@example.com" })).status, 409)
  await add({ provider: "icloud", address: "second@example.com", password: "second example only" })
  assert.notEqual((await call("/auth/exchange", "", { code, verifier })).status, 200)

  assert.equal((await call("/api/info", first)).status, 200)
  assert.equal((await call("/api/service/stop", first, {})).status, 404)
  assert.equal((await call("/api/command", second, { command: { RequestKeychainAccess: {} } })).status, 400)
  const cmd = async (session, command) => {
    const response = await call("/api/command", session, { command })
    const payload = await response.json()
    assert.equal(response.status, 200, JSON.stringify(payload))
    assert.ok(payload.answer, JSON.stringify(payload.fault || payload.error))
    return payload.answer
  }
  const directory = async session => (await cmd(session, "Directory")).Directory
  await cmd(first, { CheckNow: null })
  const accounts = (await directory(first)).accounts
  assert.equal(accounts.length, 2)
  assert.deepEqual((await directory(second)).accounts, accounts)
  assert.deepEqual((await directory(nativeSession)).accounts, accounts)
  assert.doesNotMatch(JSON.stringify(accounts), /example only/)

  const syncAnswer = await cmd(first, { CheckNow: null })
  assert.ok(syncAnswer)
  const { webSocket } = await call("/api/connect", second, undefined, { Upgrade: "websocket" })
  const update = new Promise(resolve => webSocket.addEventListener("message", event => {
    if (JSON.parse(event.data).type === "refresh_required") resolve()
  }))
  webSocket.accept()
  const account = accounts[0].info.id
  const { Draft } = await cmd(first, { BeginDraft: { from: null, account, mode: "New", parent: null } })
  await update
  assert.equal((await cmd(second, { GetDraft: Draft.id })).Draft.id, Draft.id)
  const fields = { to: ["one@example.invalid"], cc: [], bcc: [], subject: "Across devices", body: "Hello", request_read_receipt: false }
  const saved = await cmd(second, { SaveDraft: { id: Draft.id, revision: Draft.revision, from: null, fields } })
  assert.equal((await cmd(first, { GetDraft: Draft.id })).Draft.fields.body, fields.body)
  assert.equal((await cmd(nativeSession, { GetDraft: Draft.id })).Draft.fields.body, fields.body)
  const stored = await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()
  assert.equal(stored.filter(r => r.kind === "account").length, 2)
  for (const kind of ["message", "body", "draft"]) assert.ok(stored.some(r => r.kind === kind && r.box))
  const dump = JSON.stringify(stored)
  for (const value of ["first@example.com", "second@example.com", "Across devices", "exampleonly",
    "First synthetic message", "readable first test message", vault, first.split("=")[1]]) assert.equal(dump.includes(value), false)
  const sent = await cmd(first, { SendDraft: { id: Draft.id, revision: saved.Draft.revision } })
  assert.equal(sent.Submission.state, "sent")
  const duplicateSend = await call("/api/command", first, { command: { SendDraft: { id: Draft.id, revision: saved.Draft.revision } } })
  assert.ok((await duplicateSend.json()).fault)

  const { Draft: retryDraft } = await cmd(first, { BeginDraft: { from: null, account, mode: "New", parent: null } })
  const retryFields = { to: ["retry@example.invalid"], cc: [], bcc: [], subject: "Retry synthetic", body: "Hello" }
  const retrySaved = await cmd(first, { SaveDraft: { id: retryDraft.id, revision: retryDraft.revision, from: null, fields: retryFields } })
  const rejectedSend = await call("/api/command", first, { command: { SendDraft: { id: retryDraft.id, revision: retrySaved.Draft.revision } } })
  assert.equal(rejectedSend.status, 200)
  assert.ok((await rejectedSend.json()).fault)
  assert.deepEqual((await cmd(first, { GetDraft: retryDraft.id })).Draft.fields, retryFields)
  assert.equal((await cmd(first, { SendDraft: { id: retryDraft.id, revision: retrySaved.Draft.revision } })).Submission.state, "sent")

  const inbox = async session => (await cmd(session, { View: {
    preset: "splits", route: { scope: "Inboxes", stack: null, all: false, tab: null, more: false, open: [] },
    epoch: 1, after: null, limit: 40, at_revision: null,
  } })).View
  const view = await inbox(first)
  assert.equal(view.rows.length, 2)
  const rows = view.rows.map(row => row.Thread)
  const firstRow = rows.find(row => row.facts.subject === "First synthetic message")
  assert.ok(firstRow)
  const { ReaderWithBodies } = await cmd(second, { ReaderWithBodies: { key: firstRow.key, after: null, bodies: null } })
  assert.match(ReaderWithBodies.page.messages.at(-1).text, /readable first test message/)
  await cmd(first, { SubmitMail: { key: firstRow.key, scope: "@inboxes", revision: view.revision, action: { Star: true } } })
  const changed = (await inbox(second)).rows.find(row => row.Thread?.key.id === firstRow.key.id)
  assert.equal(changed.Thread.facts.starred, true)
  const onPhone = (await inbox(nativeSession)).rows.find(row => row.Thread?.key.id === firstRow.key.id)
  assert.equal(onPhone.Thread.facts.starred, true)

  const other = await (await call("/auth/options", "", {})).json()
  assert.equal((await call("/auth/verify", "", { vault: secret(), response: device.assertion(other) })).status, 403)
  const absent = await (await call("/auth/options", "", {})).json()
  assert.equal((await call("/auth/verify", "", { response: device.assertion(absent) })).status, 403)
  webSocket.close()
  assert.equal((await call("/auth/logout", first, {})).status, 204)
  assert.equal((await call("/api/info", first)).status, 401)
  assert.equal((await call("/api/info", second)).status, 200)
  assert.equal((await call("/api/info", nativeSession)).status, 200)
})
