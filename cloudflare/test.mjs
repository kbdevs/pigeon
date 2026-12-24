import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { readFile } from "node:fs/promises"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { build } from "esbuild"
import { encodeCBOR } from "@levischuck/tiny-cbor"
import config from "./wrangler.json" with { type: "json" }

const runtime = { compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags }

test("the deployed Workers runtime can send decisions and rejects redirects", async t => {
  // A mock of global fetch would bypass workerd's Request validation.
  const bundle = await build({ bundle: true, format: "esm", write: false, stdin: {
    resolveDir: process.cwd(),
    contents: `import { classify } from "./categories.mjs"
      export default { async fetch() {
        try { return new Response((await classify([{subject:"Test receipt"}], "offline"))[0]) }
        catch { return new Response(null, {status:502}) }
      } }`,
  } })
  const urls = []
  const worker = new Miniflare(convertV4MiniflareOptions({
    ...runtime, modules: true, script: bundle.outputFiles[0].text,
    outboundService: async request => {
      urls.push(request.url)
      if (urls.length > 1) return Response.redirect("https://example.invalid/other")
      return Response.json({ answers: { email_1: { type: "choice", choice: "transactions" } } })
    },
  }))
  t.after(() => worker.dispose())
  assert.equal(await (await worker.dispatchFetch("https://pigeon.example/")).text(), "Transactions")
  assert.equal((await worker.dispatchFetch("https://pigeon.example/")).status, 502)
  assert.deepEqual(urls, Array(2).fill("https://openrouter.ai/api/v1/decisions"))
})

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
  assert.match(set || "", /^crypt_session=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000$/)
  return set.split(";")[0]
}

// Everything about the message itself is the real thing. Only the connection to the provider is not.
const sending = (await readFile(new URL("./smtp.mjs", import.meta.url), "utf8")).split("export async function verifySmtp")[0]
const mailPlugin = {
  name: "local-mail-fixtures",
  setup(esbuild) {
    esbuild.onResolve({ filter: /^\.\/(?:imap|smtp)\.mjs$/ }, args => ({ path: args.path, namespace: "mail-fixture" }))
    esbuild.onLoad({ filter: /.*/, namespace: "mail-fixture" }, args => ({
      loader: "js", resolveDir: import.meta.dirname,
      contents: args.path === "./imap.mjs" ? `
        export async function verifyImap(account) {
          if (account.address === "declined@example.com") throw new Error("fixture sign-in rejected")
        }
        export async function fetchInbox(account) {
          if (globalThis.__testSyncDelay) await new Promise(resolve => setTimeout(resolve, globalThis.__testSyncDelay))
          const first = account.address === "first@example.com"
          const sender = first ? "Apple <noreply@apple.com>" : "Google <security@google.com>"
          const subject = first ? "First synthetic message" : "Second synthetic message"
          const body = first ? "This is the readable first test message." : "This is the readable second test message."
          const raw = "From: " + sender + "\\r\\nReply-To: replies@example.net\\r\\nTo: " + account.address + "\\r\\nDate: Tue, 10 Dec 2024 12:00:00 +0000\\r\\nMessage-ID: <" + (first ? "first" : "second") + "@example.net>\\r\\nSubject: " + subject + "\\r\\nMIME-Version: 1.0\\r\\nContent-Type: text/plain; charset=UTF-8\\r\\nContent-Transfer-Encoding: 8bit\\r\\n\\r\\n" + body + "\\r\\n"
          const messages = [{ uid: first ? 1 : 2, unseen: true, starred: false, headerOnly: !first, raw }, ...(globalThis.__testNewMail?.[account.address] || [])]
          return { uidValidity: "9001", messages }
        }
        export async function fetchImapBody(account, validity, uid) {
          if (validity !== "9001") throw Error("Wrong folder")
          globalThis.__testBodyReads = (globalThis.__testBodyReads || 0) + 1
          return { uid, raw: "From: Google <security@google.com>\\r\\nTo: " + account.address +
            "\\r\\nSubject: Second synthetic message\\r\\nContent-Type: text/html; charset=utf-8\\r\\n\\r\\n" +
            "<html><head><title>Hidden title</title><style>p{color:red}</style></head><body><!-- note --><p>Recovered email text</p>&#847;&zwnj;&nbsp;<p>&amp;&nbsp;more</p></body></html>" }
        }
        export async function listInboxSince(account, since) {
          globalThis.__testHistoryCalls ||= []
          globalThis.__testHistoryCalls.push({ method: "list", account: account.address, since })
          return { uidValidity: "9001", uids: account.address === "first@example.com" ? [3, 1, 4] : [2] }
        }
        export async function fetchInboxByUIDs(account, uidValidity, uids) {
          globalThis.__testHistoryCalls ||= []
          globalThis.__testHistoryCalls.push({ method: "fetch", account: account.address, uidValidity, uids })
          const messages = uids.map(uid => ({ uid, unseen: true, starred: false, raw:
            "From: Archive <archive@example.net>\\r\\nReply-To: replies@example.net\\r\\nTo: " + account.address +
            "\\r\\nDate: Sat, 10 Feb 2024 12:00:00 +0000\\r\\nMessage-ID: <history-" + uid + "@example.net>\\r\\n" +
            "Subject: Older synthetic archive\\r\\nMIME-Version: 1.0\\r\\nContent-Type: text/plain; charset=UTF-8\\r\\n\\r\\n" +
            "An older synthetic message for category history.\\r\\n" }))
          return { uidValidity, messages }
        }
        export async function fetchHeaders(account, uidValidity, uids) {
          globalThis.__testHeaderCalls ||= []
          globalThis.__testHeaderCalls.push({ account: account.address, uidValidity, uids })
          // Everything except the second fixture message offers a way to unsubscribe.
          return new Map(uids.map(uid => [uid, uid === 2 ? [] : [{ key: "list-unsubscribe", value: "<https://example.net/u>" }]]))
        }
        export async function updateFlags() {}
        export const fetchIdentities = null, fetchParts = null
        export async function saveSent() { return true }
      ` : sending + `
        export async function verifySmtp(account) {
          if (account.address === "declined@example.com") throw new Error("fixture sign-in rejected")
        }
        let rejectedRetry = false
        export async function sendSmtp(account, draft) {
          globalThis.__testSmtpSends ||= []
          const files = []
          for (const { read, ...file } of draft.files) { let data = ""; for await (const part of read()) data += part; files.push({ ...file, data }) }
          globalThis.__testSmtpSends.push({ account: account.address, fields: draft.fields, trackingURL: draft.trackingURL || null, files })
          if (draft.fields.to.includes("lost-reply@example.invalid"))
            throw Object.assign(new Error("provider response lost"), { uncertain: true })
          if (draft.fields.to.includes("retry@example.invalid") && !rejectedRetry) {
            rejectedRetry = true
            throw new Error("fixture send rejected")
          }
        }
      `,
    }))
  },
}

function instrumentTestWorker(script) {
  return script.replace(/async fetch\((\w+)([^)]*)\)\s*\{/g, (_match, request, rest) => `
    async fetch(${request}${rest}) {
      if (this.sql) {
        globalThis.__testOutlookCalls ||= []
        globalThis.__testDecisionCalls ||= []
        globalThis.__testHistoryCalls ||= []
        globalThis.__testLogs ||= []
        const originalWaitUntil = this.ctx.waitUntil.bind(this.ctx)
        this.ctx.waitUntil = promise => {
          globalThis.__testBackground = Promise.resolve(promise)
          return originalWaitUntil(promise)
        }
        if (!globalThis.__testLogsPatched) {
          globalThis.__testLogsPatched = true
          for (const level of ["log", "info", "warn", "error"]) console[level] = (...args) =>
            globalThis.__testLogs.push(args.map(value => String(value)).join(" "))
        }
        globalThis.fetch = async (input, init) => {
          const url = String(input)
          if (url === "https://openrouter.ai/api/v1/decisions") {
            globalThis.__testDecisionCalls.push({ url, method: init.method, headers: init.headers, body: String(init.body || "") })
            if (globalThis.__testDecisionFailures > 0) {
              globalThis.__testDecisionFailures--
              return new Response("temporary outage", { status: 503 })
            }
            const choice = globalThis.__testChoice || "promotions"
            // After a lesson, the mock sorter gets the moved message and all the plain examples right.
            const learned = init.body.includes("Offline test rule.") && Object.entries({ Re: "primary", "Can you approve": "primary", "Your essay": "primary", Interview: "primary",
              Question: "primary", "Your Jamba": "transactions", Shipped: "transactions" }).find(([start]) => JSON.parse(init.body).state.email_1.subject.startsWith(start))?.[1]
            if (init.body.includes("Offline test rule.")) return Response.json({ answers: { email_1: { type: "choice", choice: learned || "updates" } } })
            // It takes no mail with an unsubscribe link for a note.
            return Response.json({ answers: Object.fromEntries(Object.entries(JSON.parse(init.body).questions).map(([id, { criteria }]) =>
              [id, criteria.many ? { type: "choice", choice: "many", probabilities: { one: 0.2, many: 0.8 } }
                : { type: "choice", choice: globalThis.__testPeople && criteria.primary ? "primary" : choice, probabilities: { [choice]: 0.3 } }])) })
          }
          if (url === "https://openrouter.ai/api/v1/chat/completions") {
            const body = JSON.parse(init.body);
            (globalThis.__testModelCalls ||= []).push(body)
            const { questions } = JSON.parse(globalThis.__testDecisionCalls.at(-1)?.body || "{}")
            // Teaching gets the prompt back with one more rule. Writing gets a letter.
            const content = body.response_format ? JSON.stringify({ ...questions.email_1.criteria, primary: "A person writing to the reader.", rules: ["Offline test rule."], learned: "Test mail goes elsewhere." })
              : "Hi,\\n\\nThank you for writing.\\n\\nSam"
            return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] })
          }
          globalThis.__testOutlookCalls.push({ url, method: init.method, headers: init.headers, body: String(init.body || "") })
          if (url.endsWith("/token")) return Response.json({ access_token: "synthetic-access-token", refresh_token: "synthetic-refresh-token", expires_in: 3600 })
          if (url.includes("/me?")) return Response.json({ id: "synthetic-ms-id", mail: "outlook@example.test" })
          if (url.includes("/mailFolders/inbox/messages")) return Response.json({ value: [] })
          if (url.includes("/mailFolders/inbox")) return Response.json({ id: "synthetic-inbox" })
          throw new Error("unexpected synthetic request")
        }
        if (new URL(${request}.url).pathname === "/api/info" && ${request}.headers.get("x-test-db")) {
          if (${request}.headers.has("x-test-queue-sort")) {
            this.env.PIGEON_REPROCESS = "fixture"
            this.sql.exec("INSERT OR IGNORE INTO mail_reprocess VALUES('fixture','queued')")
          }
          const legacy = ${request}.headers.get("x-test-legacy-session")
          if (legacy) {
            this.sql.exec("UPDATE unlocked SET expires = ? WHERE id = ?", Date.now() + 43200000, legacy)
            this.sessions.clear() // The table changed underneath the object, as it would before a restart.
          }
          const failures = ${request}.headers.get("x-test-decision-failures")
          if (failures) globalThis.__testDecisionFailures = Number(failures)
          globalThis.__testChoice = ${request}.headers.get("x-test-choice") || globalThis.__testChoice
          // Everything that may stay in Primary does.
          if (${request}.headers.has("x-test-people")) globalThis.__testPeople = ${request}.headers.get("x-test-people") === "1"
          // Labels as an older version left them: no mark of the sorter that chose them, and no check for mass mail.
          const oldLabel = ${request}.headers.get("x-test-old-label")
          if (oldLabel) await this.index.messages.commit(book => {
            for (const { sorter, categoryConfirmed, bulk, ...row } of this.index.messages.rows.values()) book.put({ ...row, category: oldLabel })
          })
          const syncDelay = ${request}.headers.get("x-test-sync-delay")
          if (syncDelay) globalThis.__testSyncDelay = Number(syncDelay)
          const advance = Number(${request}.headers.get("x-test-advance-minutes"))
          if (advance) {
            const now = Date.now() + advance * 60000
            Date.now = () => now
          }
          const newUID = ${request}.headers.get("x-test-add-uid")
          if (newUID) {
            globalThis.__testNewMail ||= {}
            globalThis.__testNewMail[newUID] = [{ uid: 3, unseen: true, starred: false, raw:
              "From: Store <orders@shop.sample-store.net>\\r\\nReply-To: replies@example.net\\r\\nTo: " + newUID +
              "\\r\\nDate: Tue, 10 Dec 2024 13:00:00 +0000\\r\\nMessage-ID: <new-order@sample-store.net>\\r\\n" +
              "Subject: New synthetic order\\r\\nList-Unsubscribe: <https://shop.sample-store.net/u>\\r\\nMIME-Version: 1.0\\r\\nContent-Type: multipart/related; boundary=inline-boundary\\r\\n\\r\\n" +
              "--inline-boundary\\r\\nContent-Type: text/plain; charset=UTF-8\\r\\n\\r\\nYour synthetic order is ready for collection.\\r\\n" +
              "--inline-boundary\\r\\nContent-Type: text/html; charset=UTF-8\\r\\n\\r\\n" +
              '<img src=cid:pic><img src="cid:pic"><img data-src="cid:pic" src="https://example.test/logo.png">' + Array(30).fill('<img src=cid:big>').join('') + '\\r\\n' +
              "--inline-boundary\\r\\nContent-Type: image/png\\r\\nContent-ID: <pic>\\r\\nContent-Disposition: inline; filename=picture.png\\r\\n" +
              "Content-Transfer-Encoding: base64\\r\\n\\r\\nAQID\\r\\n" +
              "--inline-boundary\\r\\nContent-Type: application/pdf\\r\\nContent-Disposition: attachment; filename=report.pdf\\r\\n" +
              "Content-Transfer-Encoding: base64\\r\\n\\r\\nUERG\\r\\n" +
              "--inline-boundary\\r\\nContent-Type: image/png\\r\\nContent-ID: <big>\\r\\nContent-Disposition: inline; filename=big.png\\r\\n" +
              "Content-Transfer-Encoding: base64\\r\\n\\r\\n" + "AQID".repeat(21846) + "\\r\\n--inline-boundary--\\r\\n" }]
          }
          const codeUID = ${request}.headers.get("x-test-add-code")
          if (codeUID) (globalThis.__testNewMail[codeUID] ||= []).push({ uid: 50, unseen: true, starred: false, raw:
            "From: Example Access <noreply@access.sample-store.net>\\r\\nTo: " + codeUID + "\\r\\nDate: " + new Date().toUTCString() +
            "\\r\\nMessage-ID: <code@sample-store.net>\\r\\nSubject: Example Access login code\\r\\nList-Unsubscribe: <https://sample-store.net/u>\\r\\n" +
            "MIME-Version: 1.0\\r\\nContent-Type: text/html; charset=UTF-8\\r\\n\\r\\n" +
            "<h1>Your Example Access code</h1><table><tr>" + [..."482913"].map(n => "<td>" + n + "</td>").join("") +
            "</tr></table><p>This code expires after 10 minutes.</p>" })
          if (${request}.headers.get("x-test-await")) await globalThis.__testBackground
          return Response.json({
            progress: this.sql.exec("SELECT * FROM sort_progress").toArray(),
            bodyReads: globalThis.__testBodyReads || 0,
            pages: this.sql.exec("SELECT page, hex(box) AS box FROM mail_page ORDER BY page").toArray(),
            rows: ["vault", "unlocked", "pending"].flatMap(table => this.sql.exec("SELECT * FROM " + table).toArray()),
            outlookCalls: globalThis.__testOutlookCalls,
            decisionCalls: globalThis.__testDecisionCalls,
            historyCalls: globalThis.__testHistoryCalls,
            headerCalls: globalThis.__testHeaderCalls || [],
            smtpSends: globalThis.__testSmtpSends || [],
            logs: globalThis.__testLogs,
            modelCalls: globalThis.__testModelCalls || [],
          })
        }
      }
`)
}

test("passkeys, local mail accounts and shared mailbox sessions", { timeout: 20000 }, async t => {
  const ENROLLMENT_KEY = secret(), MAIL_KEY = secret(), vault = secret()
  assert.equal(MAIL_KEY.length, 43)
  const bundle = await build({
    entryPoints: ["worker.mjs"], bundle: true, write: false, format: "esm", platform: "browser",
    external: ["cloudflare:*"], target: "es2022", plugins: [mailPlugin],
  })
  const script = instrumentTestWorker(bundle.outputFiles[0].text)
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    // Inspect storage and synthetic Microsoft calls only in this test bundle.
    script,
    ...runtime,
    bindings: { RP_ID: "pigeon.example", ENROLLMENT_KEY, MAIL_KEY, OPENROUTER_API_KEY: "synthetic-openrouter-key",
      MICROSOFT_CLIENT_ID: "synthetic-client-id",
      MICROSOFT_CLIENT_SECRET: "synthetic-client-secret" },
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
  const frame = await call("/mail-images")
  assert.equal(frame.status, 200)
  assert.match(frame.headers.get("content-security-policy"), /default-src 'none'; img-src data: https:/)
  assert.equal(frame.headers.get("referrer-policy"), "no-referrer")
  assert.match(frame.headers.get("cache-control"), /no-transform/)
  assert.match(await frame.text(), /<body><\/body>/)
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
  // The same address again replaces its app password.
  assert.deepEqual(await (await call("/api/accounts", second, { ...firstInput, address: "FIRST@example.com" })).json(), { ok: true, updated: true })
  assert.equal((await call("/api/accounts", first, { ...firstInput, alias: "alias@icloud.example" })).status, 400)
  await add({ provider: "icloud", address: "second@example.com", password: "second example only", alias: "alias@icloud.example" })
  assert.equal((await call("/api/accounts", first, { provider: "icloud", address: "third@example.com",
    password: "third example only", alias: "ALIAS@icloud.example" })).status, 409)
  assert.notEqual((await call("/auth/exchange", "", { code, verifier })).status, 200)

  assert.equal(cookie(await call("/api/info", first)), first)
  assert.equal((await call("/api/service/stop", first, {})).status, 404)
  assert.equal((await call("/api/command", second, { command: { RequestKeychainAccess: {} } })).status, 400)
  const cmd = async (session, command) => {
    const response = await call("/api/command", session, { command })
    if (command === "Directory") assert.equal(cookie(response), session)
    const payload = await response.json()
    assert.equal(response.status, 200, JSON.stringify(payload))
    assert.ok(payload.answer, JSON.stringify(payload.fault || payload.error))
    return payload.answer
  }
  const directory = async session => (await cmd(session, "Directory")).Directory
  await cmd(first, { CheckNow: null })
  const accounts = (await directory(first)).accounts
  assert.equal(accounts.length, 2)
  const account = accounts[0].info.id
  const icloud = accounts.find(row => row.info.address === "second@example.com")
  assert.deepEqual(icloud.identities.map(identity => identity.address), ["second@example.com", "alias@icloud.example"])
  assert.deepEqual((await directory(second)).accounts, accounts)
  assert.deepEqual((await directory(nativeSession)).accounts, accounts)
  assert.doesNotMatch(JSON.stringify(accounts), /example only/)

  const syncAnswer = await cmd(first, { CheckNow: null })
  assert.ok(syncAnswer)
  const inbox = async (session, tab = null, scope = "Inboxes", epoch = 1) => (await cmd(session, { View: {
    preset: "splits", route: { scope, stack: null, all: false, tab, more: false, open: [] },
    epoch, after: null, limit: 40, at_revision: null,
  } })).View
  const dbInfo = headers => call("/api/info", first, undefined, { "x-test-db": "1", ...headers })
  const awaitBackground = async () => {
    const response = await dbInfo({ "x-test-await": "1" })
    assert.equal(response.status, 200)
    return response.json()
  }
  const initialSort = await awaitBackground()
  assert.equal(initialSort.decisionCalls.length, 0, "initial inbox import must not invoke OpenRouter")
  // The list lives in encrypted pages. No message has a row of its own.
  const readable = (dump, text) => dump.pages.some(page => Buffer.from(page.box, "hex").includes(text))
  assert.equal(initialSort.rows.some(row => row.kind === "message"), false)
  assert.deepEqual(initialSort.pages.map(page => page.page), [0])
  assert.equal(readable(initialSort, "First synthetic"), false)
  for (const scope of ["Inboxes", { Mailbox: account + "/inbox" }]) {
    const landing = await inbox(first, null, scope)
    assert.equal(landing.active_tab, "primary")
    assert.equal(landing.count.total, 0)
    assert.deepEqual(landing.tabs.map(t => t.name), ["Primary", "Transactions", "Updates", "Promotions", "All Mail"])
    const all = await inbox(nativeSession, "all", scope)
    assert.equal(all.active_tab, "all")
    assert.equal(all.count.total, scope === "Inboxes" ? 2 : 1)
  }
  // Personal, Work and School are lists of accounts chosen on the device.
  for (const [ids, total] of [[[account, icloud.info.id], 2], [[icloud.info.id], 1], [[], 0]]) {
    const group = await inbox(first, "all", { Accounts: ids })
    assert.equal(group.active_tab, "all")
    assert.equal(group.count.total, total)
  }
  const show = (accountID, shown, session = first) => cmd(session, { ShowInInbox: { account: accountID, shown } })
  const inInbox = async session => Object.fromEntries((await directory(session)).accounts.map(row => [row.info.address, row.in_inbox]))
  assert.deepEqual(await inInbox(first), { "first@example.com": true, "second@example.com": true })
  // Turn one off while its mail is syncing. The sync must not turn it back on.
  await dbInfo({ "x-test-sync-delay": "100" })
  const duringSync = cmd(first, { CheckNow: null })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(await show(icloud.info.id, false), "Configured")
  await duringSync
  await dbInfo({ "x-test-sync-delay": "0" })
  assert.deepEqual(await inInbox(second), { "first@example.com": true, "second@example.com": false })
  const subjects = async (scope, tab = "all") => (await inbox(second, tab, scope)).rows.map(row => row.Thread.facts.subject)
  assert.deepEqual(await subjects("Inboxes"), ["First synthetic message"])
  const partial = await inbox(second, "all")
  assert.deepEqual([partial.count.unread, partial.tabs.at(-1).unread], [1, 1])
  const partialDirectory = await directory(second)
  assert.deepEqual([partialDirectory.inbox.total, partialDirectory.unified[0].count.total], [1, 1])
  assert.equal(partialDirectory.boxes.find(row => row.account === icloud.info.id).count.unread, 1, "its own inbox keeps its count")
  // It stays in its own inbox, its group and search.
  assert.deepEqual(await subjects({ Mailbox: icloud.info.id + "/inbox" }), ["Second synthetic message"])
  assert.equal((await subjects({ Accounts: [account, icloud.info.id] })).length, 2)
  const { SearchPage: found } = await cmd(second, { SearchMail: { text: "synthetic", scope: "@live", after: null, limit: 40 } })
  assert.equal(found.total, 2)
  const setting = (await awaitBackground()).rows.filter(row => row.kind === "inbox")
  assert.equal(setting.length, 1)
  assert.doesNotMatch(setting[0].box, /shown|false/)
  for (const input of [null, {}, { account: icloud.info.id }, { account: icloud.info.id, shown: "yes" }, { account: "missing", shown: false }]) {
    const refused = await (await call("/api/command", first, { command: { ShowInInbox: input } })).json()
    assert.ok(refused.fault, JSON.stringify(input))
  }
  assert.equal((await call("/api/command", "", { command: { ShowInInbox: { account, shown: false } } })).status, 401)
  await show(icloud.info.id, true, second)
  assert.deepEqual(await inInbox(first), { "first@example.com": true, "second@example.com": true })
  const initialInbox = await inbox(first, "all")
  assert.equal(initialInbox.count.total, 2)
  assert.equal(initialInbox.count.unread, 2)
  assert.deepEqual(initialInbox.rows.map(row => row.Thread.facts.sender_icon).sort(),
    ["/sender-icons/apple.png", "/sender-icons/google.png"])
  const firstMessage = initialInbox.rows.find(row => row.Thread.facts.subject === "First synthetic message").Thread
  await dbInfo({ "x-test-sync-delay": "100" })
  const syncing = cmd(first, { CheckNow: null })
  await new Promise(resolve => setTimeout(resolve, 10))
  const [starAction, readAction] = await Promise.all([
    cmd(first, { SubmitMail: { key: firstMessage.key, scope: "@inboxes", revision: initialInbox.revision, action: { Star: true } } }),
    cmd(first, { SubmitMail: { key: firstMessage.key, scope: "@inboxes", revision: initialInbox.revision, action: { Read: true } } }),
  ])
  await syncing
  assert.deepEqual([starAction.Action, readAction.Action], [0, 0], "flag actions wait for the same account sync")
  const afterConcurrentActions = (await inbox(first, "all")).rows.find(row => row.Thread.key.id === firstMessage.key.id).Thread
  assert.equal(afterConcurrentActions.facts.starred, true)
  assert.equal(afterConcurrentActions.facts.unread, false, "simultaneous flag actions preserve each other")
  const { View: unreadOnly } = await cmd(first, { View: {
    route: { scope: "Inboxes", tab: "all", unread: true }, epoch: 1, after: null, limit: 40 } })
  assert.deepEqual(unreadOnly.rows.map(row => row.Thread.facts.subject), ["Second synthetic message"])
  assert.equal(unreadOnly.tabs.at(-1).unread, 1)
  await cmd(first, { SubmitMail: { key: firstMessage.key, scope: "@inboxes", revision: initialInbox.revision, action: { Read: false } } })
  await dbInfo({ "x-test-sync-delay": "0" })
  const { ReaderWithBodies: appleReader } = await cmd(second, { ReaderWithBodies: { key: firstMessage.key, after: null, bodies: null } })
  assert.equal(appleReader.page.messages[0].header.sender_icon, "/sender-icons/apple.png")
  const secondMessage = initialInbox.rows.find(row => row.Thread.facts.subject === "Second synthetic message").Thread
  const { ReaderWithBodies: googleReader } = await cmd(second, { ReaderWithBodies: { key: secondMessage.key, after: null, bodies: null } })
  assert.equal(googleReader.page.messages[0].header.sender_icon, "/sender-icons/google.png")

  assert.match(googleReader.bodies[0][1].html, /Recovered email text/)
  assert.equal((await inbox(first, "all")).rows.find(row => row.Thread.key.id === secondMessage.key.id).Thread.facts.preview,
    "Recovered email text & more", "without styles, scripts or invisible padding")
  assert.equal(googleReader.page.messages[0].header.unread, true)
  await cmd(nativeSession, { ReaderWithBodies: { key: secondMessage.key, after: null, bodies: null } })
  assert.equal((await awaitBackground()).bodyReads, 1, "reuse a recovered encrypted body on every device")
  const injected = await dbInfo({ "x-test-add-uid": "first@example.com" })
  assert.equal(injected.status, 200)
  assert.ok(await cmd(first, { CheckNow: null }))
  const sorted = await awaitBackground()
  assert.equal(sorted.decisionCalls.length, 1)
  const decision = sorted.decisionCalls[0]
  assert.equal(decision.url, "https://openrouter.ai/api/v1/decisions")
  assert.equal(decision.method, "POST")
  assert.equal(new Headers(decision.headers).get("authorization"), "Bearer synthetic-openrouter-key")
  const asked = JSON.parse(decision.body)
  assert.deepEqual(asked, {
    model: "liquid/d1.3-ultra",
    provider: { zdr: true, data_collection: "deny", allow_fallbacks: false },
    state: { email_1: { domain: "sample-store.net", subject: "New synthetic order", preview: "Your synthetic order is ready for collection." } },
    questions: asked.questions,
  })
  assert.deepEqual(Object.keys(asked.questions), ["email_1", "email_1_reader"], "mail with an unsubscribe header has to prove that it is a note")
  assert.equal(readable(sorted, "Promotions"), false)
  assert.equal(sorted.decisionCalls.length, 1)
  const allView = await inbox(first, "all")
  assert.equal(allView.count.total, 3)
  assert.equal(allView.count.unread, 3)
  assert.deepEqual(allView.tabs.map(({ id, unread }) => [id, unread]), [
    ["primary", 0], ["transactions", 0], ["updates", 0], ["promotions", 1], ["all", 3],
  ])
  const promotions = (await cmd(first, { View: {
    preset: "splits", route: { scope: "Inboxes", stack: null, all: false, tab: "promotions", more: false, open: [] },
    epoch: 2, after: null, limit: 40, at_revision: null,
  } })).View
  assert.equal(promotions.active_tab, "promotions")
  assert.equal(promotions.count.total, 1)
  assert.equal(promotions.count.unread, 1)
  assert.equal(promotions.rows_total, 1)
  assert.equal(promotions.rows[0].Thread.facts.category, "Promotions")
  const individual = (await cmd(second, { View: {
    preset: "splits", route: { scope: { Mailbox: account + "/inbox" }, stack: null, all: false, tab: "promotions", more: false, open: [] },
    epoch: 3, after: null, limit: 40, at_revision: null,
  } })).View
  assert.equal(individual.active_tab, "promotions")
  assert.equal(individual.count.total, 1)
  assert.equal(individual.count.unread, 1)
  assert.equal(individual.rows_total, 1)
  assert.deepEqual(individual.tabs.map(({ id, unread }) => [id, unread]), [
    ["primary", 0], ["transactions", 0], ["updates", 0], ["promotions", 1], ["all", 2],
  ])
  assert.equal(individual.rows[0].Thread.facts.category, "Promotions")
  assert.equal((await inbox(first, "all")).rows.find(row => row.Thread.facts.subject === "Second synthetic message").Thread.facts.sender_icon,
    "/sender-icons/google.png")
  const { ReaderWithBodies: newReader } = await cmd(second, { ReaderWithBodies: {
    key: promotions.rows[0].Thread.key, after: null, bodies: null,
  } })
  const inlineBody = newReader.bodies[0][1].html
  assert.equal(inlineBody.match(/data:image\/png;base64,AQID(?=["'>])/g)?.length, 2)
  assert.match(inlineBody, /data-src="cid:pic"/)
  assert.ok(new TextEncoder().encode(inlineBody).byteLength <= 2 * 1024 * 1024)
  assert.ok((inlineBody.match(/data:image\/png;base64/g) || []).length < 32)
  assert.deepEqual(newReader.page.messages[0].header.attachments.map(file => file.name), ["report.pdf"])
  assert.equal(newReader.page.messages[0].header.attachments[0].mime, "application/pdf")
  const persistedBody = sorted.rows.find(row => row.kind === "body" && row.id === promotions.rows[0].Thread.key.id)
  assert.ok(persistedBody)
  assert.ok(persistedBody.box.length < 16 * 1024)
  const { RichBody } = await cmd(first, { RichBody: { key: promotions.rows[0].Thread.key } })
  assert.equal(RichBody.html === inlineBody, true)
  assert.equal(newReader.page.messages[0].header.sender_icon, "/api/sender-icon/" + promotions.rows[0].Thread.key.id)
  assert.equal((await call("/api/sender-icon/" + promotions.rows[0].Thread.key.id)).status, 401)
  assert.ok(await cmd(first, { CheckNow: null }))
  const rechecked = await awaitBackground()
  assert.equal(rechecked.decisionCalls.length, 1, "re-check must not classify the same message again")
  const { webSocket } = await call("/api/connect", second, undefined, { Upgrade: "websocket" })
  const update = new Promise(resolve => webSocket.addEventListener("message", event => {
    if (JSON.parse(event.data).type === "refresh_required") resolve()
  }))
  webSocket.accept()
  const { Draft } = await cmd(first, { BeginDraft: { from: null, account, mode: "New", parent: null } })
  await update
  assert.equal((await cmd(second, { GetDraft: Draft.id })).Draft.id, Draft.id)
  const fields = { to: ["one@example.invalid"], cc: [], bcc: [], subject: "Across devices", body: "Hello", request_read_receipt: false }
  const saved = await cmd(second, { SaveDraft: { id: Draft.id, revision: Draft.revision, from: null, fields } })
  assert.equal((await cmd(first, { GetDraft: Draft.id })).Draft.fields.body, fields.body)
  assert.equal((await cmd(nativeSession, { GetDraft: Draft.id })).Draft.fields.body, fields.body)
  const stored = await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()
  assert.equal(stored.rows.filter(r => r.kind === "account").length, 2)
  for (const kind of ["body", "draft"]) assert.ok(stored.rows.some(r => r.kind === kind && r.box))
  const { rows: storedRows, pages: storedPages, progress, logs } = stored, dump = JSON.stringify([storedRows, storedPages, progress, logs])
  for (const value of ["first@example.com", "second@example.com", "Across devices", "exampleonly",
    "First synthetic message", "readable first test message", vault, first.split("=")[1]]) assert.equal(dump.includes(value), false)
  const sent = await cmd(first, { SendDraft: { id: Draft.id, revision: saved.Draft.revision } })
  assert.equal(sent.Submission.state, "sent")
  const defaultSend = (await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()).smtpSends.at(-1)
  assert.equal(defaultSend.trackingURL, null)
  assert.equal((await call("/api/tracking", first)).status, 200)
  assert.deepEqual((await (await call("/api/tracking", first)).json()).items, [])
  const duplicateSend = await call("/api/command", first, { command: { SendDraft: { id: Draft.id, revision: saved.Draft.revision } } })
  assert.ok((await duplicateSend.json()).fault)

  const { Draft: trackedDraft } = await cmd(first, { BeginDraft: { from: null, account, mode: "New", parent: null } })
  const trackedFields = { to: ["tracked@example.invalid"], cc: [], bcc: [], subject: "Synthetic tracked message",
    body: "Synthetic body with no personal data", track_opens: true }
  const trackedSaved = await cmd(second, { SaveDraft: { id: trackedDraft.id, revision: trackedDraft.revision,
    from: null, fields: trackedFields } })
  assert.deepEqual(trackedSaved.Draft.fields, trackedFields)
  assert.equal((await cmd(first, { GetDraft: trackedDraft.id })).Draft.fields.track_opens, true)
  assert.equal((await call("/api/tracking")).status, 401)
  assert.equal((await call("/api/tracking", first, undefined, { Origin: "https://elsewhere.example" })).status, 403)
  assert.equal((await call("/api/tracking", first, {})).status, 400)
  const trackedSent = await cmd(second, { SendDraft: { id: trackedDraft.id, revision: trackedSaved.Draft.revision } })
  assert.equal(trackedSent.Submission.state, "sent")
  const sendCapture = (await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()).smtpSends.at(-1)
  const pixelURL = new URL(sendCapture.trackingURL)
  assert.equal(pixelURL.origin, origin)
  assert.match(pixelURL.pathname, /^\/o\/[\w-]{43}\.gif$/)
  const pixelToken = pixelURL.pathname.match(/^\/o\/([\w-]{43})\.gif$/)[1]
  assert.equal((await (await call("/api/tracking", second)).json()).items.length, 1)
  assert.equal((await (await call("/api/tracking", nativeSession)).json()).items.length, 1)
  const trackedDBBeforePixel = JSON.stringify((await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()).rows)
  const wrongPixel = await call(`/o/${secret()}.gif`)
  assert.equal(wrongPixel.status, 200)
  await new Promise(resolve => setTimeout(resolve, 5))
  const trackedDBAfterWrongPixel = JSON.stringify((await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()).rows)
  assert.equal(trackedDBAfterWrongPixel, trackedDBBeforePixel)
  const headPixel = await worker.dispatchFetch(origin + pixelURL.pathname, { method: "HEAD" })
  assert.equal(headPixel.status, 200)
  assert.equal(headPixel.headers.get("content-type"), "image/gif")
  assert.equal(JSON.stringify((await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()).rows),
    trackedDBBeforePixel)
  const firstPixel = await call(pixelURL.pathname)
  assert.equal(firstPixel.status, 200)
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal((await call(pixelURL.pathname)).status, 200)
  const trackedItems = (await (await call("/api/tracking", first)).json()).items
  assert.equal(trackedItems.length, 1)
  assert.equal(typeof trackedItems[0].opened, "number")
  const firstOpened = trackedItems[0].opened
  await new Promise(resolve => setTimeout(resolve, 5))
  await call(pixelURL.pathname)
  assert.equal((await (await call("/api/tracking", second)).json()).items[0].opened, firstOpened)
  const trackedInspect = await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()
  const trackedDB = JSON.stringify(trackedInspect.rows)
  for (const value of [pixelToken, "tracked@example.invalid", "Synthetic tracked message", "Synthetic body with no personal data"])
    assert.equal(trackedDB.includes(value), false)
  for (const value of [pixelToken, "tracked@example.invalid", "Synthetic tracked message", "Synthetic body with no personal data"])
    assert.equal(JSON.stringify(trackedInspect.logs).includes(value), false)
  assert.equal((await call("/api/tracking", "", { id: trackedItems[0].id })).status, 401)
  assert.equal((await call("/api/tracking", second, { id: trackedItems[0].id }, { Origin: "https://elsewhere.example" })).status, 403)
  const deleteResponse = await call("/api/tracking", second, { id: trackedItems[0].id })
  assert.equal(deleteResponse.status, 200)
  assert.deepEqual(await deleteResponse.json(), { ok: true })
  assert.deepEqual((await (await call("/api/tracking", first)).json()).items, [])
  const trackedRowsAfterDelete = JSON.stringify((await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()).rows)
  await call(pixelURL.pathname)
  assert.equal(JSON.stringify((await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()).rows), trackedRowsAfterDelete)

  const { Draft: aliasDraft } = await cmd(first, { BeginDraft: { from: null, account: icloud.info.id, mode: "New", parent: null } })
  const invalidSender = await call("/api/command", first, { command: { SaveDraft: { id: aliasDraft.id,
    revision: aliasDraft.revision, from: "unlisted@icloud.example", fields } } })
  assert.ok((await invalidSender.json()).fault)
  const aliasSaved = await cmd(first, { SaveDraft: { id: aliasDraft.id, revision: aliasDraft.revision,
    from: "alias@icloud.example", fields } })
  assert.equal(aliasSaved.Draft.from, "alias@icloud.example")
  assert.equal((await cmd(second, { GetDraft: aliasDraft.id })).Draft.from, "alias@icloud.example")
  const moved = await cmd(nativeSession, { SaveDraft: { id: aliasDraft.id, revision: aliasSaved.Draft.revision,
    from: "first@example.com", fields } })
  assert.equal(moved.Draft.id, aliasDraft.id)
  assert.equal(moved.Draft.account, accounts.find(a => a.info.address === "first@example.com").info.id)
  assert.equal((await cmd(first, { GetDraft: aliasDraft.id })).Draft.fields.body, fields.body)
  assert.equal((await cmd(nativeSession, { SendDraft: { id: moved.Draft.id, revision: moved.Draft.revision } })).Submission.account, moved.Draft.account)

  const startOutlook = async session => {
    const response = await call("/api/outlook/start", session, {})
    assert.equal(response.status, 200, await response.clone().text())
    return new URL((await response.json()).url)
  }
  const wrongSessionURL = await startOutlook(first)
  assert.equal((await call("/api/outlook/finish", second, { code: "synthetic-code",
    state: wrongSessionURL.searchParams.get("state") })).status, 409)
  const outlookURL = await startOutlook(first)
  const outlookFinish = await call("/api/outlook/finish", first, { code: "synthetic-code",
    state: outlookURL.searchParams.get("state") })
  const finishText = await outlookFinish.clone().text()
  const afterOutlook = await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()
  assert.equal(outlookFinish.status, 200, `${finishText} ${JSON.stringify(afterOutlook.outlookCalls)}`)
  assert.deepEqual(await outlookFinish.json(), { ok: true })
  const outlookCalls = afterOutlook.outlookCalls
  assert.equal(outlookCalls.length, 3)
  const tokenForm = new URLSearchParams(outlookCalls[0].body)
  assert.equal(tokenForm.get("client_id"), "synthetic-client-id")
  assert.equal(tokenForm.get("client_secret"), "synthetic-client-secret")
  assert.equal(tokenForm.get("code_verifier").length, 43)
  assert.ok(outlookCalls.every(({ headers, method }) => headers.authorization || method === "POST"))
  assert.ok((await directory(first)).accounts.some(row => row.info.address === "outlook@example.test"))
  assert.deepEqual((await directory(second)).accounts, (await directory(first)).accounts)
  const outlookStored = JSON.stringify(afterOutlook.rows)
  for (const value of ["synthetic-access-token", "synthetic-refresh-token", "synthetic-client-secret"])
    assert.equal(outlookStored.includes(value), false)
  assert.ok(afterOutlook.rows.some(row => row.kind === "account" && row.box))

  const { Draft: retryDraft } = await cmd(first, { BeginDraft: { from: null, account, mode: "New", parent: null } })
  const retryFields = { to: ["retry@example.invalid"], cc: [], bcc: [], subject: "Retry synthetic", body: "Hello" }
  const retrySaved = await cmd(first, { SaveDraft: { id: retryDraft.id, revision: retryDraft.revision, from: null, fields: retryFields } })
  const rejectedSend = await call("/api/command", first, { command: { SendDraft: { id: retryDraft.id, revision: retrySaved.Draft.revision } } })
  assert.equal(rejectedSend.status, 200)
  assert.ok((await rejectedSend.json()).fault)
  assert.deepEqual((await cmd(first, { GetDraft: retryDraft.id })).Draft.fields, retryFields)
  assert.equal((await cmd(first, { SendDraft: { id: retryDraft.id, revision: retrySaved.Draft.revision } })).Submission.state, "sent")

  const { Draft: pending } = await cmd(first, { BeginDraft: { account, mode: "New" } })
  const { Draft: sending } = await cmd(first, { SaveDraft: { id: pending.id, revision: pending.revision,
    fields: { ...retryFields, to: ["lost-reply@example.invalid"] } } })
  const pendingVersion = { id: sending.id, revision: sending.revision }
  for (const session of [first, nativeSession]) {
    const result = await call("/api/command", session, { command: { SendDraft: pendingVersion } })
    assert.match((await result.json()).fault.reason, /uncertain/)
  }
  const retryCapture = await (await call("/api/info", first, undefined, { "x-test-db": "1" })).json()
  assert.equal(retryCapture.smtpSends.filter(d => d.fields.to.includes("lost-reply@example.invalid")).length, 1)
  await cmd(first, { DiscardDraft: pendingVersion })

  const view = await inbox(first, "all")
  assert.equal(view.rows.length, 3)
  const rows = view.rows.map(row => row.Thread)
  const firstRow = rows.find(row => row.facts.subject === "First synthetic message")
  assert.ok(firstRow)
  const { ReaderWithBodies } = await cmd(second, { ReaderWithBodies: { key: firstRow.key, after: null, bodies: null } })
  assert.match(ReaderWithBodies.page.messages.at(-1).text, /readable first test message/)
  await cmd(first, { SubmitMail: { key: firstRow.key, scope: "@inboxes", revision: view.revision, action: { Star: true } } })
  const changed = (await inbox(second, "all")).rows.find(row => row.Thread?.key.id === firstRow.key.id)
  assert.equal(changed.Thread.facts.starred, true)
  const onPhone = (await inbox(nativeSession, "all")).rows.find(row => row.Thread?.key.id === firstRow.key.id)
  assert.equal(onPhone.Thread.facts.starred, true)

  const { Draft: reply } = await cmd(first, { BeginDraft: { account: firstRow.key.account, mode: "ReplyAll", parent: firstRow.key.id } })
  assert.deepEqual(reply.fields.to, ["replies@example.net"])
  assert.deepEqual(reply.fields.cc, [])
  assert.match(reply.quote, /^On .*Dec 10, 2024.*, Apple <noreply@apple\.com> wrote:\n> This is the readable first test message\.$/)
  const unquoted = await cmd(first, { SaveDraft: { id: reply.id, revision: reply.revision, from: null, fields: reply.fields, quote: false } })
  assert.equal(unquoted.Draft.quote, "")
  reply.revision = unquoted.Draft.revision

  // Two files, one of them in two parts. They leave with the message, and nothing of them stays.
  const { Draft: carrier } = await cmd(first, { BeginDraft: { account: firstRow.key.account, mode: "New", zone: "America/Los_Angeles" } })
  const big = randomBytes(720 * 1024 + 11), bigID = randomUUID(), smallID = randomUUID(), partOf = (bytes, n) => bytes.subarray(n * 720 * 1024, (n + 1) * 720 * 1024).toString("base64")
  const uploads = async () => (await (await dbInfo({})).json()).rows.filter(row => row.kind === "upload")
  const bad = async command => assert.ok((await (await call("/api/command", first, { command })).json()).fault, JSON.stringify(command).slice(0, 90))
  for (const n of [0, 1]) assert.equal(await cmd(first, { UploadPart: { draft: carrier.id, file: bigID, index: n, data: partOf(big, n) } }), "Stored")
  await cmd(first, { UploadPart: { draft: carrier.id, file: smallID, index: 0, data: "aGVsbG8=" } })
  assert.equal((await uploads()).length, 3)
  assert.doesNotMatch(JSON.stringify(await uploads()), /aGVsbG8/)
  for (const change of [{ file: "nope" }, { index: -1 }, { index: 99 }, { data: "not base64!" }, { data: "" }, { data: "A".repeat(983044) }, { draft: randomUUID() }])
    await bad({ UploadPart: { draft: carrier.id, file: smallID, index: 0, data: "aGVsbG8=", ...change } })
  const attach = (revision, more) => ({ AttachFile: { id: carrier.id, revision, file: bigID, name: "../big.bin", mime: "application/x-test", size: big.length, parts: 2, ...more } })
  for (const change of [{ size: 1 }, { parts: 1 }, { file: randomUUID() }, { size: 11 * 1024 * 1024, parts: 16 }]) await bad(attach(carrier.revision, change))
  let { Draft: loaded } = await cmd(first, attach(carrier.revision))
  ;({ Draft: loaded } = await cmd(first, attach(loaded.revision, { file: smallID, name: "hello.txt", mime: "text/plain", size: 5, parts: 1 })))
  assert.deepEqual(loaded.attachments.map(({ name, mime, size }) => ({ name, mime, size })), [{ name: "big.bin", mime: "application/x-test", size: big.length }, { name: "hello.txt", mime: "text/plain", size: 5 }])
  // An app that knows nothing about files keeps them, and a new sender takes them along.
  const elsewhere = accounts.find(a => a.info.id !== carrier.account)
  ;({ Draft: loaded } = await cmd(first, { SaveDraft: { id: carrier.id, revision: loaded.revision, from: elsewhere.info.address, fields: { to: ["files@example.invalid"], cc: [], bcc: [], subject: "Files", body: "Here" } } }))
  assert.deepEqual([loaded.account, loaded.attachments.length], [elsewhere.info.id, 2])
  ;({ Draft: loaded } = await cmd(first, { SaveDraft: { id: carrier.id, revision: loaded.revision, from: null, fields: loaded.fields, files: [bigID] } }))
  assert.deepEqual([loaded.attachments.length, (await uploads()).length], [1, 2])
  assert.equal((await cmd(first, { SendDraft: { id: carrier.id, revision: loaded.revision } })).Submission.state, "sent")
  const carried = (await (await dbInfo({})).json()).smtpSends.at(-1)
  assert.equal(carried.files[0].data, big.toString("base64"))
  // iCloud keeps no copy of what it sends, so Pigeon still needs the file to save one.
  assert.equal((await uploads()).length, 2)
  await dbInfo({ "x-test-advance-minutes": "1" })
  await directory(first)
  await awaitBackground()
  assert.equal((await uploads()).length, 0)
  const { Draft: dropped } = await cmd(first, { BeginDraft: { account: firstRow.key.account, mode: "New" } })
  await cmd(first, { UploadPart: { draft: dropped.id, file: smallID, index: 0, data: "aGVsbG8=" } })
  await cmd(first, { DiscardDraft: { id: dropped.id, revision: dropped.revision } })
  assert.equal((await uploads()).length, 0)
  await bad({ UploadPart: { draft: dropped.id, file: smallID, index: 0, data: "aGVsbG8=" } })
  const otherMailbox = accounts.find(a => a.info.id !== reply.account)
  const changedReply = await call("/api/command", first, { command: { SaveDraft: { id: reply.id,
    revision: reply.revision, from: otherMailbox.info.address, fields } } })
  assert.ok((await changedReply.json()).fault)
  await cmd(first, { DiscardDraft: { id: reply.id, revision: reply.revision } })

  const other = await (await call("/auth/options", "", {})).json()
  assert.equal((await call("/auth/verify", "", { vault: secret(), response: device.assertion(other) })).status, 403)
  const absent = await (await call("/auth/options", "", {})).json()
  assert.equal((await call("/auth/verify", "", { response: device.assertion(absent) })).status, 403)

  const history = (body, session = first) => call("/api/category-history", session, body)
  assert.equal((await history({ action: "estimate", since: "2024-01-01" }, "")).status, 401)
  const decisionsBeforeEstimate = (await (await dbInfo({})).json()).decisionCalls.length
  const primaryEstimate = await (await history({ action: "estimate-primary", since: "2024-01-01" })).json()
  assert.equal(primaryEstimate.primaryOnly, true)
  assert.equal(primaryEstimate.total, 0, "Primary review must not import old mail or include Promotions")
  assert.equal((await history({ action: "start", id: primaryEstimate.id })).status, 409)
  const estimateResponse = await history({ action: "estimate", since: "2024-01-01" })
  assert.equal(estimateResponse.status, 200, await estimateResponse.clone().text())
  const estimate = await estimateResponse.json()
  assert.deepEqual(Object.keys(estimate).sort(), ["state", "id", "total", "estimatedUSD", "done", "failed", "unavailable", "since"].sort())
  assert.equal(estimate.state, "estimated")
  assert.equal(estimate.since, "2024-01-01")
  assert.equal(estimate.total, 3, "count uncategorized existing mail and the older unknown UID")
  assert.equal(estimate.estimatedUSD, 0.00004536)
  assert.equal(estimate.done, 0)
  assert.equal(estimate.failed, 0)
  assert.equal(estimate.unavailable, 0)
  assert.equal((await history({ action: "start-primary", id: estimate.id })).status, 409)
  const afterEstimate = await (await dbInfo({})).json()
  assert.equal(afterEstimate.decisionCalls.length, decisionsBeforeEstimate, "estimate must not classify messages")
  const startResponse = await history({ action: "start", id: estimate.id })
  assert.equal(startResponse.status, 200, await startResponse.clone().text())
  assert.equal((await startResponse.json()).state, "running")
  const historyRun = await awaitBackground()
  assert.deepEqual(historyRun.historyCalls.filter(row => row.method === "fetch").map(row => row.uids), [[2], [4]],
    "the message that came without its text is completed once, and history fetches only the unknown one")
  const statusResponse = await history({ action: "status" })
  assert.equal(statusResponse.status, 200, await statusResponse.clone().text())
  assert.deepEqual(await statusResponse.json(), { ...estimate, state: "completed", done: 3 })
  const repeatedStart = await history({ action: "start", id: estimate.id })
  assert.equal(repeatedStart.status, 200)
  assert.equal((await repeatedStart.json()).state, "completed")
  assert.equal((await history({ action: "start", id: "invalid-history-id" })).status, 409)
  const historyPromotions = await inbox(first, "promotions")
  assert.equal(historyPromotions.count.total, 4)
  assert.equal(historyPromotions.rows_total, 4)
  assert.ok(historyPromotions.rows.every(row => row.Thread.facts.category === "Promotions"))
  const historyPrimary = await inbox(first, "primary")
  assert.equal(historyPrimary.count.total, 0)
  assert.equal(historyPrimary.rows_total, 0)

  webSocket.close()
  // A temporary outage must never turn a failed decision into a saved Primary label.
  const beforeFailure = (await (await dbInfo({ "x-test-add-uid": "second@example.com",
    "x-test-decision-failures": "3" })).json()).decisionCalls.length
  const secondInbox = { Mailbox: icloud.info.id + "/inbox" }
  await cmd(first, { CheckNow: null })
  await awaitBackground()
  const unsorted = await inbox(first, "all", secondInbox)
  const pendingRow = unsorted.rows.find(row => row.Thread.facts.subject === "New synthetic order")
  assert.equal(pendingRow.Thread.facts.category, null)
  assert.equal((await inbox(first, "primary", secondInbox)).rows_total, 0)
  const sortingIssue = async () => (await directory(nativeSession)).accounts.find(a => a.info.id === icloud.info.id).trouble
  assert.match(await sortingIssue(), /Sorting delayed/)
  assert.equal((await awaitBackground()).decisionCalls.length, beforeFailure + 1, "honor the retry delay")
  for (const minutes of [1, 2, 4]) {
    await dbInfo({ "x-test-advance-minutes": String(minutes) })
    await directory(first)
    await awaitBackground()
  }
  assert.equal((await inbox(nativeSession, "promotions", secondInbox)).rows.some(row =>
    row.Thread.key.id === pendingRow.Thread.key.id), true)
  assert.equal(await sortingIssue(), null)
  assert.equal((await awaitBackground()).decisionCalls.length, beforeFailure + 4)

  // How many messages, not requests, went to the sorter.
  const judged = dump => dump.decisionCalls.reduce((sum, call) => sum + Object.keys(JSON.parse(call.body).state).length, 0)
  const primaryCount = async () => (await inbox(first, "primary")).rows_total
  const total = (await inbox(first, "all")).rows_total
  await directory(first)
  const settled = judged(await awaitBackground())
  await directory(first)
  assert.equal(judged(await awaitBackground()), settled, "mail this sorter filed is not sent again")
  // An older version put everything in Primary and never looked for a way to unsubscribe. The next sync asks the
  // provider, and the one after it files the mass mail again. Nobody has to do anything.
  assert.deepEqual((await awaitBackground()).headerCalls, [], "new mail is checked as it arrives")
  await dbInfo({ "x-test-old-label": "Primary" })
  assert.equal(await primaryCount(), total)
  await directory(first)
  const checked = await awaitBackground()
  assert.equal(judged(checked), settled)
  assert.deepEqual(checked.headerCalls.map(call => [call.account, call.uids.toSorted()]).sort(), [["first@example.com", [1, 3]], ["second@example.com", [2, 3]]])
  const totals = (dump, lane) => dump.progress.filter(row => row.lane === lane).map(row => [row.total, row.done])
  assert.deepEqual(totals(checked, "headers"), [[4, 3]])
  await dbInfo({ "x-test-decision-failures": "4" })
  await directory(first)
  await awaitBackground()
  assert.equal(await primaryCount(), total, "a failed second look keeps the old label")
  await dbInfo({ "x-test-decision-failures": "0", "x-test-people": "1" })
  const beforeOld = judged(await awaitBackground())
  await directory(first)
  const again = await awaitBackground()
  assert.equal(judged(again), beforeOld + 4)
  assert.deepEqual(again.decisionCalls.slice(-4).map(call => Object.keys(JSON.parse(call.body).questions).length).sort(), [1, 2, 2, 2],
    "mass mail only stays in Primary if it is a note")
  assert.deepEqual((await inbox(first, "primary")).rows.map(row => row.Thread.facts.subject), ["Second synthetic message"])
  assert.equal((await inbox(first, "promotions")).rows_total, 3)
  assert.equal(again.progress.find(row => row.lane === "incoming").state, "sorted")
  assert.deepEqual(totals(again, "sorter 7"), [[4, 3]])
  await directory(first)
  const done = await awaitBackground()
  assert.deepEqual([judged(done), done.headerCalls.length], [judged(again), 2], "each message is checked once")

  // Labels outside Primary, from mail no person wrote, wait for the full pass.
  await dbInfo({ "x-test-old-label": "Updates", "x-test-choice": "transactions", "x-test-people": "0" })
  await directory(first)
  const beforeAll = judged(await awaitBackground())
  await dbInfo({ "x-test-queue-sort": "1" })
  assert.equal((await call("/api/command", "", { command: "Directory" })).status, 401)
  assert.equal(judged(await awaitBackground()), beforeAll)
  await directory(first)
  const allRun = await awaitBackground()
  const full = await (await history({ action: "status" })).json()
  assert.equal(full.since, "1970-01-01")
  assert.equal(full.state, "completed")
  assert.equal(full.done, 4)
  assert.equal(full.failed, 0)
  assert.equal(allRun.progress.find(row => row.lane === "history").done, 4)
  assert.ok(judged(allRun) > beforeAll, "include already categorized mail")
  for (const row of (await inbox(first, "updates")).rows) assert.equal(row.Thread.facts.subject, "New synthetic order", "only mail the provider no longer lists")
  await dbInfo({ "x-test-queue-sort": "1" })
  await directory(nativeSession)
  assert.equal(judged(await awaitBackground()), judged(allRun), "never replay a completed request")

  // A sign-in code goes straight to Primary. The model never hears about it, and every device gets the code to copy.
  await dbInfo({ "x-test-add-code": "first@example.com" })
  await cmd(first, { CheckNow: null })
  const withCode = await awaitBackground()
  assert.equal(judged(withCode), judged(allRun))
  const inPrimary = async () => (await inbox(second, "primary")).rows.map(row => row.Thread)
  const [codeRow, ...rest] = await inPrimary()
  assert.deepEqual([codeRow.facts.subject, codeRow.signin, rest.length], ["Example Access login code", { code: "482913" }, 0])
  assert.ok((await inbox(first, "all")).rows.every(row => row.Thread.signin === null || row.Thread.key.id === codeRow.key.id))
  const openMail = async key => (await cmd(first, { ReaderWithBodies: { key, after: null, bodies: null } })).ReaderWithBodies.page.messages[0]
  assert.deepEqual((await openMail(codeRow.key)).signin, { code: "482913" })
  assert.equal((await openMail(firstMessage.key)).signin, null)
  assert.equal(readable(withCode, "482913") || JSON.stringify(withCode.rows).includes("482913"), false, "the code is encrypted at rest")

  // The owner moves a message by hand. Every device sees it, the prompt learns from it, and none of that is readable at rest.
  const byHand = (await inbox(first, "all")).rows.map(row => row.Thread).find(row => row.facts.subject === "First synthetic message")
  assert.equal(byHand.facts.category, "Transactions")
  const move = category => ({ SubmitMail: { key: byHand.key, action: { File: category } } })
  assert.equal((await call("/api/command", "", { command: move("Updates") })).status, 401)
  assert.ok((await (await call("/api/command", first, { command: move("Spam") })).json()).fault)
  assert.deepEqual(await cmd(first, move("Updates")), { Action: 0 })
  assert.ok((await inbox(second, "updates")).rows.some(row => row.Thread.key.id === byHand.key.id))
  assert.equal((await call("/api/command", "", { command: { LearnSorting: null } })).status, 401)
  assert.deepEqual(await cmd(first, { LearnSorting: null }), { Learned: { note: "Learned: Test mail goes elsewhere." } })
  assert.deepEqual(await cmd(second, { LearnSorting: null }), { Learned: null })
  const { SortingRules: taught } = await cmd(second, { SortingRules: {} })
  assert.deepEqual([taught.rules, taught.undo, taught.changed], [["Offline test rule."], true, true])
  assert.deepEqual(taught.lessons.map(({ subject, from, to, note, waiting }) => ({ subject, from, to, note, waiting })),
    [{ subject: "First synthetic message", from: "Transactions", to: "Updates", note: "Test mail goes elsewhere.", waiting: false }])
  const afterLesson = await awaitBackground()
  assert.deepEqual(afterLesson.rows.filter(row => row.kind === "lesson" || row.kind === "sorter").map(row => row.kind).sort(), ["lesson", "sorter", "sorter"])
  assert.doesNotMatch(JSON.stringify([afterLesson.rows, afterLesson.progress]), /Offline test rule|Test mail goes|First synthetic/)
  assert.deepEqual((await cmd(first, { SortingRules: { action: "reset" } })).SortingRules.lessons, [])
  assert.ok((await inbox(first, "updates")).rows.some(row => row.Thread.key.id === byHand.key.id), "starting over leaves the mail where it is")

  // A draft from a few words. It answers the message, and nothing is saved until the person keeps it.
  const { Draft: answering } = await cmd(first, { BeginDraft: { account: byHand.key.account, mode: "Reply", parent: byHand.key.id } })
  const wish = { id: answering.id, account: answering.account, mode: "Reply", subject: answering.fields.subject, body: "", readers: ["Apple"], instruction: "thank them for writing" }
  assert.equal((await call("/api/command", "", { command: { WriteDraft: wish } })).status, 401)
  assert.deepEqual(await cmd(first, { WriteDraft: wish }), { WrittenDraft: { subject: null, body: "Hi,\n\nThank you for writing.\n\nSam" } })
  const { modelCalls } = await awaitBackground()
  assert.match(modelCalls.at(-1).messages[1].content, /<message_being_answered>\nFrom: Apple\n\nThis is the readable first test message\.[\s\S]*<instruction>\nthank them for writing\n/)
  assert.deepEqual((await cmd(first, { GetDraft: answering.id })).Draft, answering)
  for (const change of [{ instruction: " " }, { instruction: "x".repeat(4001) }, { mode: "Spam" }, { readers: [5] }, { body: null }, { account: "none", id: null }])
    assert.ok((await (await call("/api/command", first, { command: { WriteDraft: { ...wish, ...change } } })).json()).fault, JSON.stringify(change).slice(0, 60))
  await cmd(first, { DiscardDraft: { id: answering.id, revision: answering.revision } })

  // Two legacy devices, only one of which returns before its old 12-hour deadline.
  for (const session of [first, second]) {
    const id = createHash("sha256").update(session.split("=")[1]).digest("base64url")
    await dbInfo({ "x-test-legacy-session": id })
  }
  assert.equal(cookie(await call("/api/info", first)), first)
  const challenge = await (await call("/auth/options", "", {})).json()
  const year = { "x-test-advance-minutes": String(365 * 24 * 60) }
  await dbInfo(year)
  assert.equal((await call("/auth/verify", "", { vault, response: device.assertion(challenge) })).status, 401)
  const expired = await call("/api/info", second)
  assert.equal(expired.status, 401)
  assert.equal(expired.headers.has("Set-Cookie"), false)
  assert.equal(cookie(await call("/api/info", first)), first)
  await dbInfo(year)
  assert.equal((await directory(first)).accounts.length, 3)
  assert.equal((await directory(nativeSession)).accounts.length, 3)
  const logout = await call("/auth/logout", first, {})
  assert.equal(logout.status, 204)
  assert.match(logout.headers.get("Set-Cookie"), /crypt_session=; .*Max-Age=0$/)
  assert.equal((await call("/api/info", first)).status, 401)
  assert.equal((await call("/api/command", first, { command: "Directory" })).status, 401)
  assert.equal((await call("/api/info", nativeSession)).status, 200)
})
