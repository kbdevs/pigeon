import test from "node:test"
import assert from "node:assert/strict"
import { categories, categoryView, classify, decisionInput, decisionModel, outdated, sorter } from "./categories.mjs"
import { preview, savedPreview } from "./text.mjs"

test("decision input sends only a bounded, scrubbed excerpt and the registrable sender domain", () => {
  const input = decisionInput([{
    address: "private.person@alerts.shop.example.co.uk",
    subject: "Receipt https://shop.example.co.uk/order/secret?key=abc person@elsewhere.test code: 123456",
    snippet: `Visit www.example.test and user@example.test; password: hunter2; ${"x".repeat(2200)}`,
  }])
  assert.deepEqual(input, {
    model: decisionModel,
    provider: { zdr: true, data_collection: "deny", allow_fallbacks: false },
    state: { email_1: { domain: "example.co.uk", subject: "Receipt code:", preview: "Visit and password;" } },
    questions: input.questions,
  })
  assert.deepEqual(Object.keys(input.questions), ["email_1"])
  assert.equal(input.questions.email_1.type, "choice")
  assert.doesNotMatch(JSON.stringify(input), /private\.person|elsewhere\.test|secret|hunter2|123456/)
  const bounded = decisionInput([{ address: "sender@example.org", subject: "safe ".repeat(80), snippet: "preview ".repeat(80) }])
  assert.equal(bounded.state.email_1.subject.length, 150)
  assert.equal(bounded.state.email_1.preview.length, 170)
})

test("messages that share a request keep their own question, and mass mail cannot choose Primary", () => {
  const { state, questions } = decisionInput([
    { address: "friend@gmail.com", subject: "Lunch" },
    { address: "deals@shop.example.com", subject: "Alex, a personal note", bulk: true },
  ])
  assert.deepEqual([state.email_1.subject, state.email_2.subject], ["Lunch", "Alex, a personal note"])
  assert.match(questions.email_2.instructions, /^Sort email_2, and only email_2,/)
  assert.deepEqual(Object.keys(questions.email_1.criteria), ["primary", "transactions", "updates", "promotions"])
  assert.deepEqual(Object.keys(questions.email_2.criteria), ["transactions", "updates", "promotions"])
})

test("classify returns one filter for each message and accepts only the offered choices", async () => {
  const answer = answers => classify(answers.map((_, i) => rows[i]), "offline-key", async (_url, init) => {
    assert.equal(init.method, "POST")
    assert.equal(JSON.parse(init.body).model, decisionModel)
    return Response.json({ answers: Object.fromEntries(answers.map((value, i) => ["email_" + (i + 1), value])) })
  })
  const choice = value => ({ type: "choice", choice: value })
  const rows = Array.from({ length: 4 }, () => ({ address: "sender@business.com" }))
  assert.deepEqual(await answer(categories.map(name => choice(name.toLowerCase()))), categories)
  assert.deepEqual(await answer([choice("updates"), choice("unknown"), { type: "text", choice: "primary" }]), ["Updates", null, null])
  // A refusal is final, so the sender decides instead of asking again.
  rows[1] = { address: "friend@gmail.com" }
  rows[2] = { address: "list@gmail.com", bulk: true }
  assert.deepEqual(await answer(Array(3).fill({ type: "refusal" })), ["Updates", "Primary", "Updates"])
  await assert.rejects(answer([choice("unknown"), choice("unknown"), choice("primary")]), { message: "Invalid mail category" })
})

test("sign-in codes go to Primary without a request, also from mass mail", async () => {
  const code = { address: "noreply@business.com", subject: "Your login code", snippet: "", code: "482913", bulk: true }
  const older = { address: "noreply@business.com", subject: "482913 is your login code", snippet: "" }
  assert.deepEqual(await classify([code, older], "key", () => assert.fail("no request")), ["Primary", "Primary"])
  const other = subject => ({ address: "sender@business.com", subject })
  assert.deepEqual(await classify([other("One"), code, other("Two")], "key", async (_url, init) => {
    const { state } = JSON.parse(init.body)
    assert.deepEqual([state.email_1.subject, state.email_2.subject, state.email_3], ["One", "Two", undefined])
    return Response.json({ answers: { email_1: { type: "choice", choice: "updates" }, email_2: { type: "choice", choice: "promotions" } } })
  }), ["Updates", "Primary", "Promotions"])
})

test("classify rejects provider failures, invalid answers, truncation, and invalid JSON", async () => {
  const rows = [{ address: "sender@example.org" }]
  await assert.rejects(classify(rows, "key", async () => new Response("", { status: 503 })), { message: "Classification unavailable" })
  for (const result of [
    { answers: { email_1: { type: "text", choice: "primary" } } },
    { answers: { email_1: { type: "choice", choice: "unknown" } } },
    { answers: { email_1: { type: "choice", choice: "Primary" } } },
    { answers: { email_2: { type: "choice", choice: "primary" } } },
    { answers: { email_1: { type: "choice", choice: "primary" } }, truncated: true },
    {}, null,
  ]) {
    await assert.rejects(classify(rows, "key", async () => Response.json(result)), { message: "Invalid mail category" })
  }
  await assert.rejects(classify(rows, "key", async () => new Response("not json")), SyntaxError)
  await assert.rejects(classify(rows, "key", async () => { throw new Error("offline") }), { message: "offline" })
})

test("a new sorter looks again at Primary and at people, and leaves settled mail alone", () => {
  const old = (category, address, more) => outdated({ category, address, ...more })
  assert.equal(old("Primary", "deals@shop.example.com"), true)
  assert.equal(old("Updates", "friend@gmail.com"), true)
  assert.equal(old("Promotions", "deals@shop.com"), false)
  assert.equal(old(undefined, "friend@gmail.com"), false, "unsorted mail is not an old label")
  assert.equal(old("Primary", "friend@gmail.com", { sorter }), false)
  // Version 2 had those right. It only missed sign-in codes.
  const code = { sorter: 2, subject: "Your login code is 482913", date: Date.now() }
  assert.equal(old("Primary", "friend@gmail.com", { sorter: 2, date: Date.now() }), false)
  assert.equal(old("Updates", "noreply@shop.com", code), true)
  assert.equal(old("Updates", "noreply@shop.com", { ...code, sorter: undefined }), true, "labels from before versions existed")
  assert.equal(old("Updates", "noreply@shop.com", { ...code, date: Date.now() - 8 * 86400000 }), false, "an old code is no longer useful")
})

test("previews drop the invisible padding that marketing mail adds", () => {
  assert.equal(preview("Universit\u00e0 Bocconi " + "&#847;&zwnj;&nbsp;".repeat(200) + " Read more"), "Universit\u00e0 Bocconi Read more")
  assert.equal(preview("Tom &amp; Ana\u200c\u034f\u00ad &lt;3 &#39;hi&#x27; &bogus; R&D"), "Tom & Ana <3 'hi' &bogus; R&D")
  assert.equal(preview("&#0;&#xD800;&#9999999;ok"), "ok")
  assert.equal(preview(undefined), "")
  // Saved before this change, and cut off in the middle of an entity.
  assert.equal(savedPreview("Hello " + "&#847;".repeat(27) + "&z"), "Hello")
  assert.equal(savedPreview("Salt &peppe"), "Salt &peppe")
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
