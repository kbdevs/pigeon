import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { once } from "node:events"
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare"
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

test("independent sessions share Crypt, changes and sign-out", { timeout: 20000 }, async (t) => {
  const ENROLLMENT_KEY = secret(), ENGINE_KEY = secret()
  const engine = spawn("../out/blood-crypt", ["--demo", "--serve", "--no-web"], {
    env: { ...process.env, CRYPT_DEMO_GRANT: ENGINE_KEY },
  })
  t.after(() => engine.kill())
  const { url } = JSON.parse(String((await once(engine.stdout, "data"))[0]))
  const bundle = await build({ entryPoints: ["worker.mjs"], bundle: true, write: false, format: "esm", platform: "browser", external: ["cloudflare:workers"], target: "es2022" })
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: "2026-12-01",
    bindings: { RP_ID: "pigeon.example", ENROLLMENT_KEY, ENGINE_KEY },
    durableObjects: { INBOX: { className: "Inbox", useSQLite: true } },
    ratelimits: { LOGINS: { namespace_id: "49789", simple: { limit: 30, period: 60 } } },
    serviceBindings: {
      async ENGINE(request) {
        const target = new URL(request.url)
        assert.equal(target.host, "127.0.0.1:49789")
        assert.equal(request.headers.has("Cookie"), false)
        const res = await fetch(url + target.pathname, {
          method: request.method,
          headers: { Authorization: request.headers.get("Authorization"), "Content-Type": "application/json" },
          body: request.body ? await request.text() : undefined,
        })
        return new Response(await res.text(), { status: res.status, headers: { "Content-Type": res.headers.get("Content-Type") } })
      },
    },
  }))

  t.after(() => worker.dispose())
  const call = (path, session = "", body, headers) => worker.dispatchFetch(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Origin: origin, Cookie: session, "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  assert.equal((await call("/api/info")).status, 401)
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
  const authOptions = await authOptionsResponse.json()
  const unknownDevice = authenticator()
  const rejected = await call("/auth/verify", "", { response: unknownDevice.assertion(authOptions) })
  assert.notEqual(rejected.status, 200)
  const validOptions = await (await call("/auth/options", "", {})).json()
  assert.equal(validOptions.userVerification, "required")
  const assertion = device.assertion(validOptions)
  const firstResponse = await call("/auth/verify", "", { response: assertion })
  assert.equal(firstResponse.status, 200, await firstResponse.clone().text())
  const first = cookie(firstResponse)
  assert.equal((await call("/auth/verify", "", { response: assertion })).status, 401)
  const secondOptions = await (await call("/auth/options", "", {})).json()
  const secondResponse = await call("/auth/verify", "", { response: device.assertion(secondOptions) })
  assert.equal(secondResponse.status, 200, await secondResponse.clone().text())
  const second = cookie(secondResponse)
  assert.notEqual(first, second)

  const verifier = secret()
  const native = createHash("sha256").update(verifier).digest("base64url")
  assert.equal(native.length, 43)
  const nativeOptionsResponse = await call("/auth/options", "", { native })
  assert.equal(nativeOptionsResponse.status, 200, await nativeOptionsResponse.clone().text())
  const nativeOptions = await nativeOptionsResponse.json()
  const nativeVerify = await call("/auth/verify", "", { response: device.assertion(nativeOptions) })
  assert.equal(nativeVerify.status, 200, await nativeVerify.clone().text())
  assert.equal(nativeVerify.headers.has("Set-Cookie"), false)
  const { code } = await nativeVerify.json()
  assert.ok(code)
  const exchange = await call("/auth/exchange", "", { code, verifier })
  assert.equal(exchange.status, 200, await exchange.clone().text())
  const nativeSession = cookie(exchange)
  assert.notEqual((await call("/auth/exchange", "", { code, verifier })).status, 200)

  assert.equal((await call("/api/info", first)).status, 200)
  assert.equal((await call("/api/service/stop", first, {})).status, 404)
  assert.equal((await call("/api/command", second, { command: { RequestKeychainAccess: {} } })).status, 400)
  const cmd = async (cookie, command) => {
    const res = await call("/api/command", cookie, { command })
    const payload = await res.json()
    assert.ok(payload.answer, JSON.stringify(payload.fault || payload.error))
    return payload.answer
  }
  const directory = async (cookie) => (await cmd(cookie, "Directory")).Directory
  const accounts = (await directory(first)).accounts
  assert.ok(accounts.length)
  assert.deepEqual((await directory(second)).accounts, accounts)
  assert.deepEqual((await directory(nativeSession)).accounts, accounts)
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
  assert.equal(await cmd(first, { DiscardDraft: { id: Draft.id, revision: saved.Draft.revision } }), "Removed")

  const inbox = async cookie => (await cmd(cookie, { View: {
    preset: "splits", route: { scope: "Inboxes", stack: null, all: false, tab: null, more: false, open: [] },
    epoch: 1, after: null, limit: 40, at_revision: null,
  } })).View
  const view = await inbox(first)
  const { key, facts } = view.rows.find(row => row.Thread).Thread
  const { ReaderWithBodies } = await cmd(second, { ReaderWithBodies: { key, after: null, bodies: null } })
  assert.ok(ReaderWithBodies.page.messages.at(-1).header.text)
  await cmd(first, { SubmitMail: { key, scope: "@inboxes", revision: view.revision, action: { Star: !facts.starred } } })
  const changed = (await inbox(second)).rows.find(row => row.Thread?.key.id === key.id)
  assert.equal(changed.Thread.facts.starred, !facts.starred)
  const onPhone = (await inbox(nativeSession)).rows.find(row => row.Thread?.key.id === key.id)
  assert.equal(onPhone.Thread.facts.starred, !facts.starred)
  webSocket.close()
  assert.equal((await call("/auth/logout", first, {})).status, 204)
  assert.equal((await call("/api/info", first)).status, 401)
  assert.equal((await call("/api/info", second)).status, 200)
  assert.equal((await call("/api/info", nativeSession)).status, 200)
})
