import { open } from "./vault.mjs"

// The mail list, packed into a few large encrypted rows.
//
// Cloudflare bills by the row, and a Durable Object forgets its memory when it sleeps. With one row
// per message, every wake-up read the whole mailbox again. A page holds 2,048 messages.
//
// Pages 1 and up hold the list. Page 0 holds what changed since, so a change rewrites one small row.
// When page 0 fills up, its entries move into the pages they belong to.
export const pageSize = 2048
export const recentLimit = 512
const label = page => new TextEncoder().encode("mail-page/" + page)

async function pack(key, page, value) {
  const json = new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream("gzip"))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: label(page) }, key, await new Response(json).arrayBuffer())
  const box = new Uint8Array(12 + data.byteLength)
  box.set(iv)
  box.set(new Uint8Array(data), 12)
  return box.buffer
}

async function unpack(key, page, box) {
  const bytes = new Uint8Array(box)
  const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: label(page) }, key, bytes.slice(12))
  return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).json()
}

export class MessageList {
  static init(sql) { sql.exec("CREATE TABLE IF NOT EXISTS mail_page(page INTEGER PRIMARY KEY, box BLOB NOT NULL)") }

  constructor(storage, key) {
    this.storage = storage
    this.sql = storage.sql
    this.key = key
    this.queue = Promise.resolve()
  }

  load() { return this.loading ??= this.read().catch(err => { this.loading = null; throw err }) }

  async read() {
    const stored = this.sql.exec("SELECT page, box FROM mail_page ORDER BY page").toArray()
    if (!stored.length) return this.migrate()
    const contents = await Promise.all(stored.map(({ page, box }) => unpack(this.key, page, box)))
    const rows = new Map(), home = new Map()
    let recent = new Map()
    stored.forEach(({ page }, i) => {
      if (page === 0) recent = new Map(contents[i])
      else for (const row of contents[i]) { rows.set(row.id, row); home.set(row.id, page) }
    })
    for (const [id, row] of recent) row ? rows.set(id, row) : rows.delete(id)
    Object.assign(this, { rows, home, recent, last: stored.at(-1).page })
  }

  // Build the pages once from the older table. Its rows stay where they are as a backup.
  async migrate() {
    const rows = new Map(), home = new Map()
    let cursor = 0
    for (;;) {
      const batch = this.sql.exec("SELECT rowid,id,box FROM vault WHERE kind='message' AND rowid>? ORDER BY rowid LIMIT 512", cursor).toArray()
      if (!batch.length) break
      for (const row of await Promise.all(batch.map(r => open(this.key, "message/" + r.id, r.box)))) rows.set(row.id, row)
      cursor = batch.at(-1).rowid
    }
    const all = [...rows.values()], boxes = [[0, await pack(this.key, 0, [])]]
    for (let i = 0; i < all.length; i += pageSize) {
      const part = all.slice(i, i + pageSize), page = boxes.length
      for (const row of part) home.set(row.id, page)
      boxes.push([page, await pack(this.key, page, part)])
    }
    this.storage.transactionSync(() => this.write(boxes))
    Object.assign(this, { rows, home, recent: new Map(), last: boxes.length - 1 })
  }

  write(boxes) {
    for (const [page, box] of boxes)
      this.sql.exec("INSERT INTO mail_page VALUES(?,?) ON CONFLICT(page) DO UPDATE SET box=excluded.box", page, box)
  }

  // Every change goes through here, one at a time, so a slow sync cannot undo a newer action.
  // `change` edits the current rows and can return false to stop. `also` runs in the same
  // transaction. `still` is the last check before anything is stored.
  commit(change, also = () => {}, still = () => true) {
    const run = this.queue.then(() => this.save(change, also, still))
    this.queue = run.catch(() => {})
    return run
  }

  async save(change, also, still) {
    await this.load()
    const edits = new Map()
    const stop = change({
      get: id => (edits.has(id) ? edits.get(id) : this.rows.get(id)) ?? null,
      put: row => { edits.set(row.id, row) },
      remove: id => { edits.set(id, null) },
    }) === false
    if (stop) return false
    const next = this.plan(edits)
    const boxes = await Promise.all(next.pages.map(async ([page, value]) => [page, await pack(this.key, page, value)]))
    if (!await still()) return false
    this.storage.transactionSync(() => {
      also()
      this.write(boxes)
    })
    for (const [id, row] of edits) row ? this.rows.set(id, row) : this.rows.delete(id)
    Object.assign(this, { recent: next.recent, home: next.home, last: next.last })
    return true
  }

  plan(edits) {
    let { home, last, recent } = this
    if (!edits.size) return { home, last, recent, pages: [] }
    recent = new Map([...recent, ...edits])
    if (recent.size <= recentLimit) return { home, last, recent, pages: [[0, [...recent]]] }
    // New mail fills the last page before it starts another.
    home = new Map(home)
    let size = 0
    for (const page of home.values()) if (page === last) size++
    const pages = new Map([[0, []]])
    for (const [id, row] of recent) {
      let page = home.get(id)
      if (!page && !row) continue
      if (!page) {
        if (!last || size >= pageSize) { last++; size = 0 }
        page = last
        size++
        home.set(id, page)
      }
      if (!row) home.delete(id)
      if (!pages.has(page)) pages.set(page, [])
    }
    for (const [id, page] of home) pages.get(page)?.push(recent.get(id) ?? this.rows.get(id))
    return { home, last, recent: new Map(), pages: [...pages] }
  }
}
