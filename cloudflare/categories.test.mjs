import test from "node:test"
import assert from "node:assert/strict"
import { basePrompt, categories, categoryView, classify, decisionInput, decisionModel, outdated, sorter } from "./categories.mjs"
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

test("the model learns that an admissions office wrote, but not its name or address", () => {
  const from = (sender, address) => {
    const input = decisionInput([{ sender, address, subject: "Following up", snippet: "Did you see my last message?" }])
    assert.doesNotMatch(JSON.stringify(input.state), /dana|office of|@/i)
    return input.state.email_1.from
  }
  for (const [sender, address] of [["Office of Undergraduate Admissions", "dana@college.edu"], ["Dana Whitfield", "admission@college.edu"],
    ["Dana", "ugadmissions@college.edu"], ["Dana", "dana@admissions.college.edu"], ["Dana", "futurestudents@college.edu"], ["Dana", "apply.now@college.edu"]])
    assert.equal(from(sender, address), "admissions office", address)
  for (const [sender, address] of [["Dana Whitfield", "dana@college.edu"], ["Applyboard", "applyboard@jobs.com"], [undefined, "dana@apply.com"]])
    assert.equal(from(sender, address), undefined, address)
})

test("messages that share a request keep their own question, and mail with an unsubscribe link gets a second one", () => {
  const rows = [
    { address: "friend@gmail.com", subject: "Lunch" },
    { address: "rob@northstar.com", subject: "Last day", bulk: true },
    { address: "dana@college.edu", subject: "Alex, where do we stand?", bulk: false },
    { address: "dana@college.edu", subject: "Alex, a personal note", bulk: true },
    { sender: "Office of Admissions", address: "dana@apply-now.org", subject: "Alex?", bulk: true },
  ]
  const { state, questions } = decisionInput(rows), all = ["primary", "transactions", "updates", "promotions"]
  assert.deepEqual(rows.map((_, i) => state["email_" + (i + 1)].subject), rows.map(row => row.subject))
  assert.match(questions.email_2.instructions, /^Sort email_2, and only email_2,/)
  assert.deepEqual(rows.map((_, i) => Object.keys(questions["email_" + (i + 1)].criteria)), [all, all, all, all.slice(1), all.slice(1)], "colleges never get the choice")
  assert.deepEqual(Object.keys(questions).filter(name => name.endsWith("_reader")), ["email_2_reader"])
  assert.match(questions.email_2_reader.instructions, /email_2 could only have been written to this one reader.*untrusted data/)
  assert.deepEqual(Object.keys(questions.email_2_reader.criteria), ["one", "many"])
  const invited = decisionInput([rows[1]], { ...basePrompt, welcome: ["northstar.com"] }).questions
  assert.deepEqual(Object.keys(invited), ["email_1"], "a sender the owner wants in Primary is like any other")
})

test("a person who writes with an unsubscribe link reaches Primary, and mass mail that sounds like one does not", async () => {
  const chances = (primary, transactions, updates, promotions) => ({ primary, transactions, updates, promotions })
  const place = async (choice, probabilities, one, more = {}) => (await classify([{ address: "rob@northstar.com", subject: "Last day", snippet: "Hey Alex, I sent your letter.", bulk: true, ...more }], "key", basePrompt,
    async () => Response.json({ answers: { email_1: { type: "choice", choice, probabilities }, ...(one === undefined ? {} : { email_1_reader: { type: "choice", choice: one > .5 ? "one" : "many", probabilities: { one, many: 1 - one } } }) } })))[0]
  assert.equal(await place("primary", chances(.8, .02, .11, .07), .96), "Primary")
  assert.equal(await place("primary", chances(.8, .02, .11, .07), .84), "Updates", "it has to be sure")
  assert.equal(await place("primary", chances(.5, .02, .11, .37), .3), "Promotions", "the best of the others")
  assert.equal(await place("promotions", chances(.1, .02, .11, .77), .99), "Promotions", "both answers have to agree")
  assert.equal(await place("primary", chances(.8, .02, .07, .11)), "Promotions", "without a second answer it stays out")
  assert.equal(await place("primary"), "Updates")
  assert.equal(await place("primary", chances(.8, .02, .11, .07), .1, { bulk: false }), "Primary", "nobody asked twice about mail without a link")
})

test("classify returns one filter for each message and accepts only the offered choices", async () => {
  const answer = answers => classify(answers.map((_, i) => rows[i]), "offline-key", basePrompt, async (_url, init) => {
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
  rows[2] = { address: "dean@college.edu", bulk: true }
  assert.deepEqual(await answer(Array(3).fill({ type: "refusal" })), ["Updates", "Primary", "Updates"])
  await assert.rejects(answer([choice("unknown"), choice("unknown"), choice("primary")]), { message: "Invalid mail category" })
})

test("sign-in codes go to Primary without a request, also from mass mail", async () => {
  const code = { address: "noreply@business.com", subject: "Your login code", snippet: "", code: "482913", bulk: true }
  const older = { address: "noreply@business.com", subject: "482913 is your login code", snippet: "" }
  assert.deepEqual(await classify([code, older], "key", basePrompt, () => assert.fail("no request")), ["Primary", "Primary"])
  const other = subject => ({ address: "sender@business.com", subject })
  assert.deepEqual(await classify([other("One"), code, other("Two")], "key", basePrompt, async (_url, init) => {
    const { state } = JSON.parse(init.body)
    assert.deepEqual([state.email_1.subject, state.email_2.subject, state.email_3], ["One", "Two", undefined])
    return Response.json({ answers: { email_1: { type: "choice", choice: "updates" }, email_2: { type: "choice", choice: "promotions" } } })
  }), ["Updates", "Primary", "Promotions"])
})

test("classify rejects provider failures, invalid answers, truncation, and invalid JSON", async () => {
  const rows = [{ address: "sender@example.org" }]
  await assert.rejects(classify(rows, "key", basePrompt, async () => new Response("", { status: 503 })), { message: "Classification unavailable" })
  for (const result of [
    { answers: { email_1: { type: "text", choice: "primary" } } },
    { answers: { email_1: { type: "choice", choice: "unknown" } } },
    { answers: { email_1: { type: "choice", choice: "Primary" } } },
    { answers: { email_2: { type: "choice", choice: "primary" } } },
    { answers: { email_1: { type: "choice", choice: "primary" } }, truncated: true },
    {}, null,
  ]) {
    await assert.rejects(classify(rows, "key", basePrompt, async () => Response.json(result)), { message: "Invalid mail category" })
  }
  await assert.rejects(classify(rows, "key", basePrompt, async () => new Response("not json")), SyntaxError)
  await assert.rejects(classify(rows, "key", basePrompt, async () => { throw new Error("offline") }), { message: "offline" })
})

test("a second look covers mass mail in Primary and everything outside it, once, and leaves people and settled mail alone", () => {
  const old = (address, more) => outdated({ category: "Primary", address, sender: "", subject: "", snippet: "", sorter: 3, bulk: false, ...more })
  assert.equal(old("deals@shop.com", { bulk: true }), true)
  assert.equal(old("deals@shop.com", { bulk: true, sorter: 6 }), true)
  assert.equal(old("rob@northstar.example", { bulk: true, sorter }), false, "this version knows that a person wrote it")
  assert.equal(old("noreply@shop.com", { bulk: true, subject: "482913 is your login code" }), false, "a sign-in code stays")
  for (const more of [{}, { sorter: undefined }]) assert.equal(old("sam@northstar.example", more), true)
  assert.equal(old("sam@northstar.example", { sorter: 6 }), false, "version 6 had looked at all of Primary")
  assert.equal(old("sam@northstar.example", { bulk: undefined }), false, "first find out whether it is mass mail")
  for (const bulk of [true, false]) {
    assert.equal(old("rob@northstar.example", { category: "Updates", sorter: 6, bulk }), true, "a note may have been kept out")
    assert.equal(old("rob@northstar.example", { category: "Updates", sorter, bulk }), false)
  }
  assert.equal(old("rob@northstar.example", { category: "Updates", sorter: 6, chosen: true }), false)
  assert.equal(old("rob@northstar.example", { category: "Updates", sorter: 6, peek: true }), false, "its text is still on the way")
  assert.equal(old("rob@northstar.example", { category: "Updates", sorter: undefined, bulk: undefined }), false)
  assert.equal(old("dana@college.edu", { sorter }), false)
  assert.equal(old("friend@gmail.com", { subject: "College visit" }), false)
  assert.equal(old("sam_at_northstar_com_x7k2m9p4@icloud.com"), true, "Hide My Email is not a personal address")
  assert.equal(old("sam_at_gmail_com_x7k2m9p4@icloud.com"), false)
  assert.equal(old("dana@college.edu", { category: undefined }), false, "unsorted mail is not an old label")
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
