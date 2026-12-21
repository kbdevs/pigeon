import test from "node:test"
import assert from "node:assert/strict"
import { categories, categoryView, classify, decisionInput, decisionModel } from "./categories.mjs"

test("decision input sends only a bounded, scrubbed excerpt and the registrable sender domain", () => {
  const input = decisionInput({
    address: "private.person@alerts.shop.example.co.uk",
    subject: "Receipt https://shop.example.co.uk/order/secret?key=abc person@elsewhere.test code: 123456",
    snippet: `Visit www.example.test and user@example.test; password: hunter2; ${"x".repeat(2200)}`,
  })
  assert.deepEqual(input, {
    model: decisionModel,
    provider: { zdr: true, data_collection: "deny", allow_fallbacks: false },
    state: { domain: "example.co.uk", subject: "Receipt code:", preview: "Visit and password;" },
    questions: input.questions,
  })
  assert.deepEqual(Object.keys(input.questions), ["category"])
  assert.equal(input.questions.category.type, "choice")
  assert.doesNotMatch(JSON.stringify(input), /private\.person|elsewhere\.test|secret|hunter2|123456/)
  const bounded = decisionInput({ address: "sender@example.org", subject: "safe ".repeat(80), snippet: "preview ".repeat(80) })
  assert.equal(bounded.state.subject.length, 150)
  assert.equal(bounded.state.preview.length, 170)
})

test("classify accepts only the allowed lowercase choice values", async () => {
  for (const category of categories) {
    const result = await classify({ address: "sender@example.org" }, "offline-key", async (_url, init) => {
      assert.equal(init.method, "POST")
      assert.equal(JSON.parse(init.body).model, decisionModel)
      return Response.json({ answers: { category: { type: "choice", choice: category.toLowerCase() } } })
    })
    assert.equal(result, category)
  }
})

test("classify rejects provider failures, invalid answers, truncation, and invalid JSON", async () => {
  const row = { address: "sender@example.org" }
  await assert.rejects(classify(row, "key", async () => new Response("", { status: 503 })), { message: "Classification unavailable" })
  for (const result of [
    { answers: { category: { type: "text", choice: "primary" } } },
    { answers: { category: { type: "choice", choice: "unknown" } } },
    { answers: { category: { type: "choice", choice: "Primary" } } },
    { answers: { category: { type: "choice", choice: "primary" } }, truncated: true },
    {},
  ]) {
    await assert.rejects(classify(row, "key", async () => Response.json(result)), { message: "Invalid mail category" })
  }
  await assert.rejects(classify(row, "key", async () => new Response("not json")), SyntaxError)
  await assert.rejects(classify(row, "key", async () => { throw new Error("offline") }), { message: "offline" })
})

test("Primary is the default and All Mail is last and includes unsorted messages", () => {
  const rows = [
    { id: "primary", category: "Primary", unseen: true },
    { id: "transaction", category: "Transactions", unseen: false },
    { id: "legacy", unseen: true },
  ]
  const all = categoryView(rows, "all")
  assert.equal(all.active_tab, "all")
  assert.deepEqual(all.rows, rows)
  assert.deepEqual(all.tabs.map(tab => [tab.id, tab.unread]), [
    ["primary", 1], ["transactions", 0], ["updates", 0], ["promotions", 0], ["all", 2],
  ])
  assert.deepEqual(all.tabs.map(t => t.name), ["Primary", "Transactions", "Updates", "Promotions", "All Mail"])
  for (const selected of [null, undefined, "missing-tab", "primary"]) {
    const view = categoryView(rows, selected)
    assert.equal(view.active_tab, "primary")
    assert.deepEqual(view.rows, [rows[0]])
  }
  assert.deepEqual(categoryView(rows, "transactions").rows, [rows[1]])
})
