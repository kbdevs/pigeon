import assert from "node:assert/strict"
import test from "node:test"
import { sorter } from "./categories.mjs"
import { estimatedUSD, historyRequest, runHistory, validDate } from "./history.mjs"

function fixture(n = 1) {
  const uids = Array.from({ length: n }, (_, index) => index + 1)
  const data = new Map([
    ["history/current", { id: "one", state: "running", since: "2025-01-01", total: n,
      done: 0, failed: 0, unavailable: 0, pages: ["first"], offset: 0 }],
    ["history-page/first", { account: "a", validity: "12", uids }],
    ["account/a", { id: "a", provider: "gmail" }],
    ...uids.map(uid => ["message/" + uid, { uid, id: String(uid), account: "a", validity: "12", unseen: true }]),
  ])
  const mail = {
    env: { OPENROUTER_API_KEY: "offline" }, busy: new Set(),
    storage: { transactionSync: fn => fn() }, sql: { exec: () => data.delete("history-page/first") },
    get: async (kind, id) => structuredClone(data.get(kind + "/" + id)),
    all: async kind => [...data].filter(([key]) => key.startsWith(kind + "/")).map(([, value]) => structuredClone(value)),
    put: (kind, id, value) => data.set(kind + "/" + id, structuredClone(value)),
    pack: async (_kind, _id, value) => value,
    remove: (kind, id) => data.delete(kind + "/" + id),
    commit: async (change, also, still = () => true) => {
      const edits = []
      if (change({ put: row => edits.push(row) }) === false || !await still()) return false
      also()
      for (const row of edits) mail.put("message", row.id, row)
      return true
    },
    bump: () => {},
  }
  return { mail, data, job: () => data.get("history/current") }
}

test("date and price validation preserve small dollar amounts", () => {
  assert.equal(validDate("2024-02-29"), true)
  for (const value of [null, "2026-02-29", "2000-00-00", "9999-01-01", "2025-01-01\r\n"]) {
    assert.equal(validDate(value), false)
  }
  assert.equal(estimatedUSD(0), 0)
  assert.equal(estimatedUSD(1), 0.00001512)
  assert.equal(estimatedUSD(1000), 0.01512)
})

test("cancelling during decisions prevents later batches and late writes", async () => {
  const { mail, data, job } = fixture(20)
  let unlock, calls = 0
  const hold = new Promise(resolve => { unlock = resolve })
  const decide = async rows => { calls++; await hold; return rows.map(() => "Updates") }
  const run = runHistory(mail, () => true, () => {}, decide)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 1, "twelve messages share a request")
  const cancelled = await historyRequest(mail, { action: "cancel", id: "one" }, () => true, () => assert.fail())
  assert.equal((await cancelled.json()).state, "cancelled")
  unlock()
  await run
  assert.equal(calls, 1)
  assert.equal(job().state, "cancelled")
  assert.equal(data.get("message/1").category, undefined)
  assert.equal(data.has("history-page/first"), false)
  assert.equal((await historyRequest(mail, { action: "start", id: "one" }, () => true)).status, 409)
  assert.equal(mail.busy.size, 0)
})

test("history resumes at the saved cursor, skips a concurrent sort and reports failures", async () => {
  const { mail, data, job } = fixture(127)
  data.get("message/1").category = "Primary"
  data.get("message/2").sortAttempts = 0
  let asked = 0
  const decide = async rows => {
    asked += rows.length
    return rows.map(row => row.uid === 8 ? null : "Updates")
  }
  const run = () => runHistory(mail, () => true, () => {}, decide)
  await Promise.all([run(), run()])
  assert.equal(job().state, "running")
  assert.equal(job().done, 120)
  await runHistory(mail, () => false, () => assert.fail(), decide)
  assert.equal(job().done, 120)
  await run()
  assert.equal(job().state, "completed")
  assert.equal(job().done, 127)
  assert.equal(job().failed, 1)
  assert.equal(data.get("message/1").category, "Primary")
  assert.equal(data.get("message/2").category, undefined)
  assert.equal(data.get("message/8").category, undefined)
  assert.equal(data.get("message/127").category, "Updates")
  assert.equal(data.get("message/127").unseen, true)
  assert.equal(data.has("history-page/first"), false)
  await run()
  assert.equal(asked, 125)
})

test("an explicit Primary review skips confirmed decisions, pending mail and other categories", async () => {
  const { mail, data, job } = fixture(6)
  job().primaryOnly = true
  data.get("message/1").category = "Primary"
  Object.assign(data.get("message/2"), { category: "Primary", categoryConfirmed: true })
  Object.assign(data.get("message/3"), { category: "Primary", sortAttempts: 1 })
  data.get("message/4").category = "Updates"
  data.get("message/6").category = "Primary"
  const calls = []
  await runHistory(mail, () => true, () => {}, async rows => rows.map(row => {
    calls.push(row.uid)
    return row.uid === 1 ? "Promotions" : "Primary"
  }))
  assert.deepEqual(calls, [1, 6])
  assert.equal(data.get("message/1").category, "Promotions")
  assert.equal(data.get("message/6").categoryConfirmed, true)
  assert.equal(data.get("message/5").category, undefined)
})

test("a full pass retries failed decisions without resending mail this sorter or the owner already filed", async () => {
  const { mail, data, job } = fixture(8)
  job().request = "one"
  Object.assign(data.get("message/4"), { category: "Updates", categoryConfirmed: true })
  Object.assign(data.get("message/5"), { sortAttempts: 2, retryAfter: Date.now() + 10000 })
  Object.assign(data.get("message/6"), { category: "Updates", sorter })
  Object.assign(data.get("message/7"), { category: "Primary", sorter: 1, chosen: true })
  const calls = [], outcomes = [
    () => { throw Object.assign(Error("service error"), { status: 503 }) },
    rows => rows.map(row => row.uid === 3 ? null : "Transactions"),
    rows => rows.map(() => "Transactions"),
  ]
  const run = () => runHistory(mail, () => true, () => {}, async rows => {
    calls.push(rows.map(row => row.uid))
    return outcomes[calls.length - 1](rows)
  })
  await run()
  assert.equal(job().done, 2, "the message this sorter already filed and the one the owner did")
  assert.equal(job().issue, "model-http-503")
  await run()
  assert.equal(calls.length, 1, "wait before trying again")
  job().retryAfter = 0
  await run()
  assert.equal(job().done, 7)
  assert.equal(job().issue, "model-answer")
  assert.deepEqual(data.get("history-page/first").uids, [3])
  job().retryAfter = 0
  await run()
  assert.deepEqual(calls, [[1, 2, 3, 4, 5, 8], [1, 2, 3, 4, 5, 8], [3]])
  assert.equal(data.get("message/7").category, "Primary")
  assert.equal(job().state, "completed")
  assert.equal(job().failed, 0)
  assert.equal(job().done, 8)
  assert.equal(data.get("message/4").category, "Transactions")
  assert.equal(data.get("message/4").sorter, sorter)
  assert.equal(data.get("message/6").category, "Updates")
  assert.equal(data.get("message/5").sortAttempts, undefined)
  assert.equal(data.get("message/5").retryAfter, undefined)
})

test("an incoming sync can claim its account between history batches", async () => {
  const { mail, job } = fixture(20)
  mail.index = {}
  const started = Promise.withResolvers()
  const run = runHistory(mail, () => true, () => {}, async rows => { started.resolve(); return rows.map(() => "Primary") })
  await started.promise
  assert.equal(mail.index.batch.account, "a")
  await mail.index.batch.finished
  assert.equal(mail.busy.has("a"), false)
  mail.busy.add("a")
  await run
  assert.equal(job().done, 12)
  mail.busy.delete("a")
  await runHistory(mail, () => true, () => {}, async rows => rows.map(() => "Primary"))
  assert.equal(job().state, "completed")
})
