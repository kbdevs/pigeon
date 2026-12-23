import test from "node:test"
import assert from "node:assert/strict"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { build } from "esbuild"
import config from "./wrangler.json" with { type: "json" }

// Pigeon’s own code in Cloudflare’s runtime, with a mail provider that does what each test says. `run` is the test inside the runtime.
async function inside(t, run) {
  const provider = `export const provider = { password: "good", inbox: [], validity: "7", saved: [], sent: [], visits: [] }
    const check = account => { provider.visits.push(account.password); if (account.password !== provider.password) throw Object.assign(new Error("IMAP request failed"), { reason: "password" }) }
    export async function verifyImap(account) { check(account) }
    export async function fetchInbox(account, limit, known, cursor) {
      check(account)
      if (provider.wait) await provider.wait()
      if (known.length && cursor.validity && cursor.validity !== provider.validity) return { uidValidity: provider.validity, messages: [], renumbered: true }
      const seen = new Set(known.filter(row => row.validity === provider.validity).map(row => row.uid))
      return { uidValidity: provider.validity, messages: provider.inbox.map(({ raw, ...message }) => ({ unseen: true, starred: false, ...message, ...(seen.has(message.uid) ? {} : { raw: new TextEncoder().encode(raw) }) })),
        ...(cursor.measure ? { large: provider.large ?? [] } : {}) }
    }
    export async function fetchIdentities() { return { uidValidity: provider.validity, messages: provider.inbox.map(({ uid, raw }) => ({ uid, header: new TextEncoder().encode(raw.split("\\r\\n\\r\\n")[0] + "\\r\\n\\r\\n") })) } }
    export async function fetchInboxByUIDs(account, validity, uids) { return { uidValidity: validity, messages: provider.inbox.filter(message => uids.includes(message.uid)).map(message => ({ unseen: true, starred: false, ...message, ...(message.last && uids.length > 1 ? { headerOnly: true, raw: new TextEncoder().encode(message.raw) } : { headerOnly: undefined, raw: new TextEncoder().encode(message.full ?? message.raw) }) })) } }
    export async function fetchImapBody(account, validity, uid) { const message = provider.inbox.find(message => message.uid === uid); return { uid, raw: new TextEncoder().encode(message.full ?? message.raw), outline: message.outline } }
    export async function fetchParts(account, validity, uid, parts, take) { for (const [index, part] of parts.entries()) await provider.file(part, bytes => take(bytes, index)) }
    export async function saveSent(account, { pieces, size, messageID }) { check(account); let text = ""; for await (const piece of pieces) text += piece; provider.saved.push({ text, right: text.length === size, messageID }); return true }
    export async function updateFlags() { throw Object.assign(new Error("IMAP request failed"), { reason: "connection" }) }
    export const fetchHeaders = null, listInboxSince = null`
  const { outputFiles } = await build({ bundle: true, format: "esm", write: false, external: ["cloudflare:*"],
    plugins: [{ name: "provider", setup(it) {
      it.onLoad({ filter: /\/imap\.mjs$/ }, () => ({ contents: provider }))
      // Everything about messages stays. Only the connection goes to the provider above.
      it.onLoad({ filter: /\/smtp\.mjs$/ }, async ({ path }) => ({ contents: (await (await import("node:fs/promises")).readFile(path, "utf8"))
        .replace(/export async function verifySmtp[^]*$/, `import { provider } from "./imap.mjs"
          export async function verifySmtp(account) { if (account.password !== provider.password) throw new Error("SMTP authentication failed") }
          export async function sendSmtp(account, draft) { cleanFrom(account, draft); provider.sent.push(await wholeMessage(draft)) }`) }))
    } }],
    stdin: { resolveDir: import.meta.dirname, contents: `
      import { DurableObject } from "cloudflare:workers"
      import { MailStore } from "./mail.mjs"
      import { mailKey, open } from "./vault.mjs"
      import { fileSent } from "./sent.mjs"
      import { fillGaps } from "./gaps.mjs"
      import { provider } from "./imap.mjs"
      export default { fetch: (request, env) => env.BOX.getByName("one").fetch(request) }
      export class Box extends DurableObject { async fetch() {
        const { storage } = this.ctx, index = {}, busy = new Set(), key = await mailKey("A".repeat(43)), yes = () => true
        MailStore.init(storage.sql)
        // Every request gets a store of its own, as it does in the Worker.
        const store = () => new MailStore(storage, key, busy, { RP_ID: "pigeon.example" }, index)
        const cmd = async (name, arg) => { const answer = await store().command(name, arg, yes); return answer.fault ? "FAULT " + answer.fault.reason : answer }
        const add = async (password, more = {}) => { const r = await store().add({ provider: "icloud", address: "me@example.com", password, ...more }, yes); return { status: r.status, ...await r.json() } }
        const directory = async () => (await cmd("Directory")).Directory
        const list = async (scope = "Inboxes") => (await cmd("View", { route: { scope, tab: "all" }, limit: 100 })).View.rows.map(row => row.Thread)
        const letter = (uid, subject, more = {}) => ({ uid, raw: "From: Dana <dana@school.example>\\r\\nTo: me@example.com\\r\\nSubject: " + subject + "\\r\\nDate: Tue, 1 Dec 2026 10:00:0" + uid % 10 + " +0000\\r\\nMessage-ID: <" + subject + "@school.example>\\r\\n\\r\\nHello " + subject, ...more })
        const kinds = () => Object.fromEntries(storage.sql.exec("SELECT kind, count(*) AS n FROM vault GROUP BY kind").toArray().map(row => [row.kind, row.n]))
        try { return Response.json(await (${run})({ provider, store, cmd, add, directory, list, letter, kinds, storage, key, open, busy, index, yes, fileSent, fillGaps })) } catch (err) { return new Response(err.stack, { status: 500 }) }
      } }` } })
  const worker = new Miniflare(convertV4MiniflareOptions({ modules: true, script: outputFiles[0].text, compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags, durableObjects: { BOX: { className: "Box", useSQLite: true } } }))
  t.after(() => worker.dispose())
  const response = await worker.dispatchFetch("https://pigeon.example/")
  assert.equal(response.status, 200, await response.clone().text().then(text => text.slice(0, 800)))
  return response.json()
}

test("a new app password replaces the old one, also while a check is running", { timeout: 20000 }, async t => {
  const out = await inside(t, async ({ provider, add, cmd, directory, letter, list }) => {
    provider.inbox = [letter(1, "one")]
    const out = { first: await add("good", { alias: "me@own.example" }) }
    await cmd("CheckNow")
    const [{ info }] = (await directory()).accounts
    provider.password = "new"
    await cmd("CheckNow")
    out.stopped = (await directory()).accounts.map(({ trouble, needs_sign_in, provider }) => [trouble, needs_sign_in, provider])
    out.wrong = await add("typo")
    // A check that still has the old password is on its way while the new one comes in.
    let release
    provider.wait = () => new Promise(done => { release = done })
    provider.password = "good"
    const slow = cmd("CheckNow")
    while (!release) await new Promise(done => setTimeout(done, 5))
    provider.password = "new"
    provider.wait = null
    const replaced = add("new")
    setTimeout(release, 30)
    out.replaced = await replaced
    await slow
    provider.visits.length = 0
    await cmd("CheckNow")
    out.visits = provider.visits
    const after = await directory()
    out.after = after.accounts.map(account => [account.info.id === info.id, account.info.address, account.trouble, account.identities.map(identity => identity.address)])
    out.mail = (await list()).map(row => row.facts.subject)
    out.other = [await add("new", { address: "ME@own.example" }), await add("new", { provider: "gmail" })].map(answer => answer.error)
    return out
  })
  assert.deepEqual(out.first, { status: 200, ok: true })
  assert.deepEqual(out.stopped, [["The app password stopped working", true, "icloud"]])
  assert.deepEqual(out.wrong, { status: 422, error: "The provider didn’t accept this app password. Create a new one and try again." })
  assert.deepEqual(out.replaced, { status: 200, ok: true, updated: true })
  assert.deepEqual(out.visits, ["new"])
  assert.deepEqual(out.after, [[true, "me@example.com", null, ["me@example.com", "me@own.example"]]])
  assert.deepEqual(out.mail, ["one"])
  assert.deepEqual(out.other, Array(2).fill("This address is already in Pigeon."))
})

test("a removed account takes its mail and password with it, and brings the mail back when it returns", { timeout: 20000 }, async t => {
  const out = await inside(t, async ({ provider, add, cmd, directory, letter, list, kinds, storage, key, open, index }) => {
    provider.inbox = [letter(1, "one"), letter(2, "two")]
    await add("good")
    await cmd("CheckNow")
    const [{ info }] = (await directory()).accounts, rows = await list(), key1 = rows.find(row => row.facts.subject === "one").key
    await cmd("SubmitMail", { key: key1, action: { File: "Promotions" } })
    const { Draft } = await cmd("BeginDraft", { mode: "Reply", account: info.id, parent: key1.id })
    // A check is running while the account goes.
    let release
    provider.wait = () => new Promise(done => { release = done })
    const slow = cmd("CheckNow")
    while (!release) await new Promise(done => setTimeout(done, 5))
    const removing = cmd("RemoveAccount", { account: info.id })
    release()
    provider.wait = null
    const out = { removed: await removing, again: await cmd("RemoveAccount", { account: info.id }) }
    await slow
    await cmd("CheckNow")
    const look = async () => { const dir = await directory(); return { accounts: dir.accounts.length, inbox: dir.inbox.total, drafts: dir.unified.at(-1).count.total, list: (await list()).length, search: (await cmd("SearchMail", { text: "hello" })).SearchPage.total,
      rows: (await cmd("DraftRows", {})).DraftRows.length } }
    out.gone = await look()
    out.open = await cmd("ReaderWithBodies", { key: key1 })
    out.send = await cmd("SendDraft", { id: Draft.id, revision: Draft.revision })
    const kept = storage.sql.exec("SELECT box FROM vault WHERE kind='removed'").toArray()
    out.kept = Object.keys(await open(key, "removed/" + info.id, kept[0].box)).sort()
    out.kinds = [kinds().account ?? 0, kinds().removed]
    // After a restart nothing of this is in memory any more.
    for (const name of Object.keys(index)) delete index[name]
    out.restarted = await look()
    out.back = await add("good")
    await cmd("CheckNow")
    out.returned = await look()
    out.category = (await list()).find(row => row.facts.subject === "one").facts.category
    out.same = (await directory()).accounts[0].info.id === info.id && kinds().removed === undefined
    return out
  })
  const nothing = { accounts: 0, inbox: 0, drafts: 0, list: 0, search: 0, rows: 0 }, changed = "FAULT This item changed. Refresh and try again."
  assert.deepEqual([out.removed, out.again, out.open, out.send], ["Removed", changed, changed, changed])
  assert.deepEqual(out.gone, nothing)
  assert.deepEqual(out.restarted, nothing)
  assert.ok(!out.kept.includes("password"))
  assert.deepEqual(out.kinds, [0, 1])
  assert.deepEqual(out.back, { status: 200, ok: true })
  assert.deepEqual(out.returned, { accounts: 1, inbox: 2, drafts: 1, list: 2, search: 2, rows: 1 })
  assert.deepEqual([out.category, out.same], ["Promotions", true])
})

test("sent mail carries the chosen name, and iCloud gets a copy with everything in it", { timeout: 20000 }, async t => {
  const out = await inside(t, async ({ provider, add, cmd, directory, kinds, store, storage, key, open, yes, fileSent }) => {
    await add("good")
    const [{ info }] = (await directory()).accounts, out = { long: await cmd("SetName", { name: "x".repeat(101) }), name: await cmd("SetName", { name: " Zoë\tLee " }) }
    out.shown = (await directory()).name
    const send = async (more = {}) => {
      const { Draft } = await cmd("BeginDraft", { mode: "New", account: info.id }), file = crypto.randomUUID(), data = btoa("hello file")
      await cmd("UploadPart", { draft: Draft.id, file, index: 0, data })
      const attached = await cmd("AttachFile", { id: Draft.id, revision: Draft.revision, file, name: "a.txt", mime: "text/plain", size: 10, parts: 1 })
      const saved = await cmd("SaveDraft", { id: Draft.id, revision: attached.Draft.revision, fields: { to: ["dana@school.example"], cc: [], bcc: ["boss@work.example"], subject: "Plan", body: "See file", ...more } })
      return cmd("SendDraft", { id: Draft.id, revision: saved.Draft.revision })
    }
    out.sent = (await send({ track_opens: true })).Submission.state
    out.waiting = kinds()
    await fileSent(store(), yes)
    out.early = provider.saved.length
    const wake = async () => { for (const { id, box } of storage.sql.exec("SELECT id, box FROM vault WHERE kind='sent'").toArray()) store().put("sent", id, await store().pack("sent", id, { ...await open(key, "sent/" + id, box), after: 0 })) }
    // The provider does not take it the first time.
    await wake()
    provider.password = "changed"
    await fileSent(store(), yes)
    out.failed = [provider.saved.length, kinds().sent]
    provider.password = "good"
    await wake()
    await fileSent(store(), yes)
    out.saved = provider.saved
    out.left = kinds()
    out.original = provider.sent[0]
    out.lane = storage.sql.exec("SELECT lane, state, issue FROM sort_progress WHERE lane LIKE 'sent%'").toArray()
    return out
  })
  const header = (text, name) => text.split("\r\n\r\n")[0].split("\r\n").find(line => line.startsWith(name + ": "))?.slice(name.length + 2)
  assert.deepEqual([out.long, out.name, out.shown, out.sent], ["FAULT Use up to 100 letters for your name.", "Configured", "Zoë Lee", "sent"])
  assert.deepEqual([out.waiting.draft, out.waiting.sent, out.waiting.upload, out.early], [undefined, 1, 1, 0])
  assert.deepEqual(out.failed, [0, 1])
  assert.equal(out.saved.length, 1)
  const [{ text, right, messageID }] = out.saved
  assert.ok(right && text.includes(btoa("hello file")) && !text.includes("multipart/alternative"))
  assert.equal(header(text, "Message-ID"), messageID)
  for (const name of ["Message-ID", "Date", "From", "Subject"]) assert.equal(header(text, name), header(out.original, name), name)
  assert.equal(header(text, "From"), `=?UTF-8?B?${Buffer.from("Zoë Lee").toString("base64")}?= <me@example.com>`)
  assert.deepEqual([header(text, "Bcc"), header(out.original, "Bcc")], ["boss@work.example", undefined])
  assert.match(out.original, /multipart\/alternative/)
  assert.deepEqual([out.left.sent, out.left.upload, out.left.draft], [undefined, undefined, undefined])
  assert.deepEqual(out.lane, [{ lane: "sent icloud", state: "saved", issue: null }])
})

test("an inbox with new numbers keeps its categories, and mail in the wrong place finds its date", { timeout: 20000 }, async t => {
  const out = await inside(t, async ({ provider, add, cmd, letter, list }) => {
    const trace = at => "Received: from a (b [192.0.2.1])\r\n\tby mx; " + at + " (UTC)\r\nReceived: from c; Mon, 1 Jun 2020 00:00:00 +0000\r\n"
    const late = letter(3, "late"), future = letter(4, "future")
    late.raw = trace("Thu, 3 Dec 2026 08:00:00 +0000") + late.raw
    future.raw = trace("Fri, 4 Dec 2026 08:00:00 +0000") + future.raw.replace("1 Dec 2026", "1 Dec 2031")
    provider.inbox = [letter(1, "one"), letter(2, "two"), letter(2, "two again", { uid: 5 }), late, future]
    await add("good")
    await cmd("CheckNow")
    const facts = async () => Object.fromEntries((await list()).map(({ key, facts }) => [facts.subject, [key.id, facts.category, new Date(facts.date).toISOString().slice(0, 10)]]))
    for (const row of await list()) if (row.facts.subject !== "one") await cmd("SubmitMail", { key: row.key, action: { File: "Updates" } })
    const before = await facts()
    provider.validity = "8"
    provider.inbox = [...provider.inbox.filter(message => message.uid !== 1).map(message => ({ ...message, uid: message.uid + 100 })), letter(200, "new")]
    await cmd("CheckNow")
    return { before, after: await facts() }
  })
  const { new: arrived, ...kept } = out.after, { one, ...rest } = out.before
  assert.deepEqual(kept, rest, "everything that is still there is the same message as before")
  assert.equal(arrived[1], null)
  assert.deepEqual([kept.late[2], kept.future[2], kept.two[2]], ["2026-12-03", "2026-12-04", "2026-12-01"])
})

test("mail saved without its text gets a preview and its files, once", { timeout: 20000 }, async t => {
  const out = await inside(t, async ({ provider, add, cmd, letter, list, store, storage, yes, fillGaps, index }) => {
    const head = letter(1, "big"), file = "Content-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\n\r\nFirst lines\r\n--x\r\nContent-Type: application/pdf; name=a.pdf\r\n\r\nT.0\r\n--x--\r\n"
    const crowded = letter(3, "crowded")
    provider.inbox = [{ uid: 3, raw: crowded.raw.split("Hello")[0], headerOnly: true, last: true, full: crowded.raw }, { uid: 1, raw: head.raw.split("Hello")[0], headerOnly: true, full: head.raw.split("\r\n\r\n")[0] + "\r\n" + file, outline: { token: "T", files: [{ section: "2", encoding: "base64", size: 2000000 }] } }, letter(2, "small")]
    await add("good")
    await cmd("CheckNow")
    const row = async () => { const { facts, key } = (await list()).find(row => row.facts.subject === "big"); return { preview: facts.preview, attachment: facts.attachment, key } }
    const out = { before: await row(), filled: await fillGaps(store(), yes), after: await row() }
    // There was no room for this one next to the other. It gets a round of its own.
    const preview = async () => (await list()).find(row => row.facts.subject === "crowded").facts.preview
    out.crowded = [await preview(), await fillGaps(store(), yes), await preview()]
    out.again = await fillGaps(store(), yes)
    const [{ header }] = (await cmd("ReaderWithBodies", { key: out.after.key })).ReaderWithBodies.page.messages
    out.files = header.attachments
    // An account from an earlier version: one message was opened when its files were still hidden, and nobody has measured it yet.
    const [a] = await store().all("account")
    store().put("account", a.id, await store().pack("account", a.id, { ...a, measured: undefined }))
    const old = { ...header, html: "", attachments: [] }
    store().put("body", out.after.key.id, await store().pack("body", out.after.key.id, old))
    provider.large = [1]
    await cmd("CheckNow")
    out.marked = index.messages.rows.get(out.after.key.id).peek
    out.reopened = (await cmd("ReaderWithBodies", { key: out.after.key })).ReaderWithBodies.page.messages[0].header.attachments.length
    out.peek = index.messages.rows.get(out.after.key.id).peek ?? null
    provider.large = undefined
    await cmd("CheckNow")
    out.measured = (await store().all("account"))[0].measured
    return out
  })
  assert.deepEqual([out.before.preview, out.before.attachment, out.filled, out.after.preview, out.after.attachment, out.again], ["", false, true, "First lines", true, false])
  assert.deepEqual(out.crowded, ["", true, "Hello crowded"])
  assert.deepEqual(out.files, [{ id: "0", name: "a.pdf", mime: "application/pdf", inline: false, size: 1461538, downloadable: true, cached: false, too_large: false }])
  assert.deepEqual([out.marked, out.reopened, out.peek, out.measured], [true, 1, null, true])
})

test("a file streams to the reader, and a failure is an answer or a broken stream, never half a file", { timeout: 20000 }, async t => {
  const out = await inside(t, async ({ provider, add, cmd, letter, list, store }) => {
    const big = letter(1, "big"), body = "Content-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\n\r\nHi\r\n" + ["a.pdf", "b.pdf"].map((name, i) => "--x\r\nContent-Type: application/pdf; name=" + name + "\r\n\r\nT." + i + "\r\n").join("") + "--x--\r\n"
    provider.inbox = [{ uid: 1, raw: big.raw.split("\r\n\r\n")[0] + "\r\n" + body, outline: { token: "T", files: [{ section: "2", encoding: "", size: 1500000 }, { section: "3", encoding: "", size: 9000000 }] } }]
    await add("good")
    await cmd("CheckNow")
    const [{ key }] = await list(), chunk = new Uint8Array(100000).fill(5), get = async part => { const answer = await store().file({ key, part }); return answer instanceof Response ? { type: answer.headers.get("content-type"), ...await answer.arrayBuffer().then(data => ({ size: data.byteLength }), () => ({ broken: true })) } : answer.fault.reason }
    provider.file = async (part, take) => { for (let i = 0; i < 15; i++) await take(chunk) }
    const out = { whole: await get("0"), missing: await get("7") }
    provider.file = async () => { throw Object.assign(new Error("x"), { reason: "gone" }) }
    out.gone = await get("0")
    provider.file = async () => { throw Object.assign(new Error("x"), { reason: "password" }) }
    out.password = await get("0")
    provider.file = async (part, take) => { await take(chunk); throw new Error("connection lost") }
    out.broken = await get("0")
    // The same files on their way to someone else. The second one does not fit any more.
    provider.file = async (part, take) => { for (let i = 0; i < 15; i++) await take(chunk) }
    const forward = await cmd("BeginDraft", { mode: "Forward", account: key.account, parent: key.id })
    out.forward = [forward.Draft.attachments.map(({ name, size, parts }) => [name, size, parts]), forward.Draft.left_out]
    provider.file = async () => { throw new Error("connection lost") }
    out.failed = await cmd("BeginDraft", { mode: "Forward", account: key.account, parent: key.id })
    out.drafts = (await cmd("DraftRows", {})).DraftRows.length
    return out
  })
  assert.deepEqual(out.whole, { type: "application/octet-stream", size: 1500000 })
  assert.deepEqual([out.missing, out.gone, out.password], ["This item changed. Refresh and try again.", "This item changed. Refresh and try again.", "The app password stopped working."])
  assert.deepEqual(out.broken, { type: "application/octet-stream", broken: true })
  assert.deepEqual(out.forward, [[["a.pdf", 1500000, 3]], ["b.pdf"]])
  assert.deepEqual([out.failed, out.drafts], ["FAULT Pigeon couldn’t load the files of this message. Try again.", 1])
})
