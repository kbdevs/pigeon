import test from "node:test"
import assert from "node:assert/strict"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { build } from "esbuild"
import { roughText } from "./text.mjs"
import config from "./wrangler.json" with { type: "json" }

// Node 22 has no base64 methods on arrays yet. The Workers runtime does.
Uint8Array.fromBase64 ??= text => new Uint8Array(Buffer.from(text, "base64"))
const { MailStore } = await import("./mail.mjs")

test("every account that is due gets checked, and a slow one only holds up its own place", async () => {
  const now = Date.now(), ages = { slow: 900, b: 800, c: 700, d: 600, e: 500, fresh: 10 }
  const order = [], changes = []
  let release, revision = 0
  const mail = {
    all: async () => Object.entries(ages).map(([id, age]) => ({ id, checked: now - age * 1000 })),
    get revision() { return revision },
    async sync({ id }) {
      if (id === "slow") await new Promise(done => { release = done })
      if (id === "c") revision++
      order.push(id)
    },
  }
  const round = MailStore.prototype.syncDue.call(mail, false, () => changes.push([...order]))
  await new Promise(done => setImmediate(done))
  assert.deepEqual(order, ["b", "c", "d", "e"], "the slow account has not answered yet")
  assert.deepEqual(changes, [["b", "c"]], "new mail shows as soon as its account answers")
  release()
  assert.equal(await round, true)
  assert.equal(order.at(-1), "slow")
  assert.equal(await MailStore.prototype.syncDue.call({ ...mail, all: async () => [{ id: "fresh", checked: now }] }), false)
})

test("broken markup still gives readable words, in linear time", () => {
  assert.equal(roughText("<table><select><style>a{}</style><p>Your code</select><!-- hi > there --><b>482913</b>").replace(/\s+/g, " ").trim(), "Your code 482913")
  assert.equal(roughText("no tags at all"), "no tags at all")
  assert.equal(roughText("Hi <script>never closed").trim(), "Hi")
  const started = performance.now()
  for (const part of ["<style ", "<!--", "<a", "</title", "<style></style>", "< "]) roughText(part.repeat(300000 / part.length | 0))
  assert.ok(performance.now() - started < 1000)
})

test("no single email can stop its account", { timeout: 20000 }, async t => {
  // HTMLRewriter only exists in the Workers runtime, and it is what used to throw.
  const html = body => "From: A <a@shop.example.org>\r\nSubject: Your code\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n" + body
  const layers = Array.from({ length: 300 }, (_, i) => `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n`).join("")
  const mails = [html("<p>Hello</p>"), html("<table><select><style>a{}</style></select><p>Hello</p></table>"), html("<div>".repeat(20000) + "Hello"),
    "From: A <a@shop.example.org>\r\nSubject: Your code\r\n" + layers + "Content-Type: text/plain\r\n\r\nHello", "", "\r\nHello"]
  const bundle = await build({ bundle: true, format: "esm", write: false, external: ["cloudflare:sockets"], stdin: { resolveDir: import.meta.dirname, contents: `
    import { MailStore } from "./mail.mjs"
    export default { async fetch(request) {
      const mail = Object.assign(Object.create(MailStore.prototype), { pack: async (kind, id, value) => value })
      return Response.json(await Promise.all((await request.json()).map(async raw => {
        const row = { id: "1", files: [] }, writes = []
        await mail.prepareMessage(row, { raw: new TextEncoder().encode(raw) }, writes)
        return [row.subject, row.address, row.snippet, writes.at(-1)[2].clipped]
      })))
    } }` } })
  const worker = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags }))
  t.after(() => worker.dispose())
  const response = await worker.dispatchFetch("https://pigeon.example/", { method: "POST", body: JSON.stringify(mails) })
  const from = ["Your code", "a@shop.example.org"]
  assert.deepEqual(await response.json(), [[...from, "Hello", false], [...from, "Hello", false], [...from, "Hello", false],
    [...from, "", true], ["", "", "", false], ["", "", "Hello", false]])
})

test("deleting many messages is one visit to the provider, and every request gets its own answer", { timeout: 20000 }, async t => {
  const provider = `export const visits = [], next = { reason: null }
    export async function updateFlags(account, validity, uids, changes) {
      visits.push([account.address, validity, uids, changes])
      if (next.reason) throw Object.assign(new Error("IMAP request failed"), { reason: next.reason })
    }
    export const verifyImap = null, fetchIdentities = null, fetchInbox = null, fetchImapBody = null, fetchHeaders = null, fetchParts = null, listInboxSince = null, fetchInboxByUIDs = null, saveSent = null`
  const { outputFiles } = await build({ bundle: true, format: "esm", write: false, external: ["cloudflare:*"],
    plugins: [{ name: "provider", setup: it => it.onLoad({ filter: /\/imap\.mjs$/ }, () => ({ contents: provider })) }],
    stdin: { resolveDir: import.meta.dirname, contents: `
      import { DurableObject } from "cloudflare:workers"
      import { MailStore } from "./mail.mjs"
      import { mailKey } from "./vault.mjs"
      import { visits, next } from "./imap.mjs"
      export default { fetch: (request, env) => env.BOX.getByName("one").fetch(request) }
      export class Box extends DurableObject { async fetch() {
        const { storage } = this.ctx, index = {}, busy = new Set(), key = await mailKey("A".repeat(43))
        MailStore.init(storage.sql)
        // Every request gets a store of its own, as it does in the Worker.
        const store = () => new MailStore(storage, key, busy, {}, index), mail = store()
        mail.put("account", "a", await mail.pack("account", "a", { id: "a", provider: "icloud", address: "me@example.com", password: "x" }))
        for (const id of ["f1", "f2"]) mail.put("attachment", id, "sealed")
        await mail.commit(book => { for (let n = 1; n <= 9; n++) book.put({ id: "m" + n, account: "a", uid: n, validity: n === 9 ? "old" : "7", unseen: true, starred: false, files: n === 1 ? ["f1"] : n === 6 ? ["f2"] : [] }) })
        const change = (n, action, account = "a") => store().command("SubmitMail", { key: { account, id: "m" + n }, action })
        const many = (...list) => Promise.all(list.map(args => change(...args))), left = () => [...index.messages.rows.keys()].join(" ")
        const out = { rounds: [] }
        for (const [reason, ...list] of [
          [null, [1, "Trash"], [2, "Trash"], [99, "Trash"], [3, "Trash"], [3, "Trash"], [4, { Read: true }], [4, "Archive"], [5, "constructor"], [5, "Trash", "b"]],
          ["refused UID COPY", [6, "Trash"], [7, "Trash"], [8, { Star: true }]], ["password", [6, "Archive"], [9, "Archive"]]]) {
          next.reason = reason
          const answers = await many(...list)
          out.rounds.push({ answers: answers.map(answer => answer.fault?.reason ?? answer.Action), visits: visits.splice(0).map(visit => visit.slice(1)), left: left() })
        }
        out.seen = index.messages.rows.get("m8").starred
        out.files = storage.sql.exec("SELECT id FROM vault WHERE kind='attachment'").toArray().map(row => row.id)
        out.lanes = storage.sql.exec("SELECT lane, state, total, failed, issue FROM sort_progress ORDER BY lane").toArray().map(Object.values)
        return Response.json(out)
      } }` } })
  const worker = new Miniflare(convertV4MiniflareOptions({ modules: true, script: outputFiles[0].text, compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags, durableObjects: { BOX: { className: "Box", useSQLite: true } } }))
  t.after(() => worker.dispose())
  const response = await worker.dispatchFetch("https://pigeon.example/")
  assert.equal(response.status, 200, await response.clone().text().then(text => text.slice(0, 400)))
  const { rounds, seen, files, lanes } = await response.json()
  const changed = "This item changed. Refresh and try again."
  assert.deepEqual(rounds, [
    { answers: [0, 0, changed, 0, 0, 0, 0, "This action isn’t available.", changed], left: "m5 m6 m7 m8 m9",
      visits: [["7", [1, 2, 3], { trash: true }], ["7", [4], { unseen: false }], ["7", [4], { archive: true }]] },
    { answers: [...Array(2).fill("Couldn’t move 2 messages to Trash. Try again in a minute."), "Couldn’t update the message. Try again in a minute."],
      left: "m5 m6 m7 m8 m9", visits: [["7", [6, 7], { trash: true }], ["7", [8], { starred: true }]] },
    { answers: Array(2).fill("Couldn’t archive the message. The app password stopped working."), left: "m5 m6 m7 m8 m9",
      visits: [["7", [6], { archive: true }], ["old", [9], { archive: true }]] },
  ])
  assert.deepEqual([seen, files], [false, ["f2"]], "what failed stays as it was, and only a deleted message loses its files")
  assert.deepEqual(lanes, [["archive icloud", "failed", 1, 1, "password"], ["starred icloud", "failed", 1, 1, "refused UID COPY"], ["trash icloud", "failed", 2, 2, "refused UID COPY"]])
})
