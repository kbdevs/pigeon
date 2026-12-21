import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"

// Runs in Cloudflare's own runtime, because its row counters are what the bill uses.
const source = count => `
import { DurableObject } from "cloudflare:workers"
import { MessageList, pageSize, recentLimit } from "./messages.mjs"
import { mailKey, open, seal } from "./vault.mjs"
export default { fetch: (request, env) => env.BOX.getByName("one").fetch(request) }
export class Box extends DurableObject {
  async fetch() {
    const real = this.ctx.storage, cursors = []
    const sql = { exec: (...args) => { const cursor = real.sql.exec(...args); cursors.push(cursor); return cursor } }
    const storage = { sql, transactionSync: fn => real.transactionSync(fn) }
    const spent = () => { const sum = { read: 0, written: 0 }
      for (const c of cursors.splice(0)) { c.toArray(); sum.read += c.rowsRead; sum.written += c.rowsWritten } return sum }
    const key = await mailKey("A".repeat(43)), out = {}
    const message = (n, more = {}) => ({ id: "id-" + n, account: "a", uid: n, unseen: true, starred: false, files: [], date: n,
      subject: "Synthetic subject number " + n, sender: "Sender " + n % 40, address: "s" + n % 40 + "@example.com", snippet: "Words that begin message " + n, ...more })
    sql.exec("CREATE TABLE vault(kind TEXT, id TEXT, box TEXT NOT NULL, PRIMARY KEY(kind,id))")
    sql.exec("CREATE INDEX vault_kind ON vault(kind)")
    MessageList.init(sql)
    for (let i = 0; i < ${count}; i += 500) {
      const boxes = await Promise.all(Array.from({ length: Math.min(500, ${count} - i) }, (_, k) => seal(key, "message/id-" + (i + k), message(i + k))))
      real.transactionSync(() => boxes.forEach((box, k) => sql.exec("INSERT INTO vault VALUES('message',?,?)", "id-" + (i + k), box)))
    }
    spent()

    // What every wake-up used to cost.
    let cursor = 0
    for (;;) {
      const batch = sql.exec("SELECT rowid,id,box FROM vault WHERE kind='message' AND rowid>? ORDER BY rowid LIMIT 128", cursor).toArray()
      if (!batch.length) break
      cursor = batch.at(-1).rowid
    }
    out.oldWake = spent()

    let list = new MessageList(storage, key)
    await list.load()
    out.migrate = spent()
    const wake = async () => { list = new MessageList(storage, key); await list.load(); return spent() }
    out.wake = await wake()
    out.count = list.rows.size

    // One sorting batch adds 12 messages. The old layout wrote each one and its two indexes.
    await list.commit(book => { for (let n = 0; n < 12; n++) book.put(message(${count} + n, { category: "Updates" })) })
    out.batch = spent()
    const old = await Promise.all(Array.from({ length: 12 }, (_, n) => seal(key, "message/x" + n, message(n))))
    old.forEach((box, n) => sql.exec("INSERT INTO vault VALUES('message',?,?)", "x" + n, box))
    out.oldBatch = spent()

    // Two changes that overlap must both survive, and a stopped one must leave no trace.
    await Promise.all([
      list.commit(book => book.put({ ...book.get("id-5"), starred: true })),
      list.commit(book => book.put({ ...book.get("id-5"), unseen: false })),
      list.commit(book => { book.remove("id-6") }),
      list.commit(book => { book.put({ ...book.get("id-7"), starred: true }) }, () => {}, async () => false),
      list.commit(book => { book.remove("id-8"); return false }),
    ])
    await list.commit(() => { throw new Error("broken change") }).catch(() => {})
    await list.commit(book => { book.remove("id-9") }, () => { throw new Error("failed write") }).catch(() => {})
    const state = () => ({ both: list.rows.get("id-5").starred && !list.rows.get("id-5").unseen, removed: !list.rows.has("id-6"),
      untouched: list.rows.get("id-7").starred === false && list.rows.has("id-8") && list.rows.has("id-9"), size: list.rows.size })
    out.live = state()
    await wake()
    out.stored = state()

    // Fill the small page until it folds into the large ones, then change and delete across the seam.
    for (let i = 0; i < recentLimit + 40; i += 100)
      await list.commit(book => { for (let n = 0; n < 100; n++) book.put(message(${count} + 100 + i + n)) })
    await list.commit(book => { book.remove("id-10"); book.put({ ...book.get("id-5"), starred: false }); book.put(message(${count} + 100, { subject: "Edited" })) })
    const before = JSON.stringify([...list.rows].sort())
    await wake()
    out.folded = { same: before === JSON.stringify([...list.rows].sort()), gone: !list.rows.has("id-6") && !list.rows.has("id-10"),
      edited: list.rows.get("id-" + (${count} + 100)).subject, unstarred: list.rows.get("id-5").starred === false }
    const pages = real.sql.exec("SELECT page, length(box) AS size, hex(substr(box, 1, 4000)) AS start FROM mail_page").toArray()
    out.pages = pages.length
    out.largest = Math.max(...pages.map(p => p.size))
    out.wrongKey = await new MessageList(storage, await mailKey("B".repeat(43))).load().then(() => "opened", () => "refused")
    out.backup = real.sql.exec("SELECT count(*) AS n FROM vault WHERE kind='message' AND id LIKE 'id-%'").one().n
    out.pageSize = pageSize
    return Response.json(out)
  }
}`

test("a 30,000 message mailbox wakes in a few rows, and every change survives a restart", { timeout: 60000 }, async () => {
  const count = 30000
  const { outputFiles } = await build({ stdin: { contents: source(count), resolveDir: import.meta.dirname, loader: "js" },
    bundle: true, format: "esm", write: false, external: ["cloudflare:workers"] })
  const flare = new Miniflare(convertV4MiniflareOptions({ modules: true, script: outputFiles[0].text, compatibilityDate: "2026-12-01",
    durableObjects: { BOX: { className: "Box", useSQLite: true } } }))
  try {
    const response = await flare.dispatchFetch("http://test/")
    assert.equal(response.status, 200, await response.clone().text().then(text => text.slice(0, 400)))
    const out = await response.json()
    console.log("rows read per wake-up", out.oldWake.read, "->", out.wake.read, "| rows written per batch of 12", out.oldBatch.written, "->", out.batch.written,
      "| migration", JSON.stringify(out.migrate), "| pages", out.pages, "largest", out.largest)
    assert.equal(out.count, count)
    assert.ok(out.oldWake.read >= count)
    assert.ok(out.wake.read <= Math.ceil(count / out.pageSize) + 2, "a wake-up reads one row per page")
    assert.equal(out.batch.written, 1)
    assert.ok(out.migrate.written <= Math.ceil(count / out.pageSize) + 1)
    for (const state of [out.live, out.stored])
      assert.deepEqual(state, { both: true, removed: true, untouched: true, size: count + 12 - 1 })
    assert.deepEqual(out.folded, { same: true, gone: true, edited: "Edited", unstarred: true })
    assert.ok(out.largest < 1_000_000, "a page stays well under Cloudflare's 2 MB row limit")
    assert.equal(out.wrongKey, "refused")
    assert.equal(out.backup, count, "the older rows stay as a backup")
  } finally { await flare.dispose() }
})
