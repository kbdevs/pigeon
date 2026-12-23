// The whole page against an invented mailbox
import { beforeEach, expect, test } from "bun:test"
import { $, answers, box, label, leave, message, notice, press, rows, same, start, startOver, toasts, type, until, watching } from "./mailbox.fixture.mjs"

await start()
beforeEach(startOver)

test("search results stay on the page while mail changes behind them", async () => {
  press("k", window, { metaKey: true })
  type($("#palette-input"), "essay")
  press("Enter", $("#palette-input"))
  await until(() => $(".search-bar-count")?.textContent === "60 results")
  press("ArrowDown")
  press("ArrowDown")
  const before = rows(), search = $(".search-bar-input")
  search.focus()
  search.value = "essay by lee"

  // The search field had looked for mail while someone typed.
  await Bun.sleep(200)
  // A notice alone changes nothing, and nothing loads for it.
  expect(await watching(notice)).toEqual({ gone: [], shown: [] })
  expect(box.calls).toEqual(["Directory"])
  expect(same(rows(), before)).toBe(true)

  box.mail.unshift(message(0, "Essay from today"))
  box.revision++
  const { gone, shown } = await watching(notice)
  expect(shown).toEqual([])
  expect(rows()[0].textContent).toContain("Essay from today")
  // It fills whole pages, so only the last row makes room.
  expect(gone).toEqual(["Essay 40"])
  expect(same(rows().slice(1), before.slice(0, 39))).toBe(true)
  expect(rows()[2].classList.contains("is-cursor")).toBe(true)
  expect([search.value, document.activeElement === search, $(".search-bar-count").textContent]).toEqual(["essay by lee", true, "61 results"])
  search.blur()
  press("Escape")
  // The mailbox behind the search catches up.
  await until(() => rows()[0].textContent.includes("Essay from today"))
})

test("a refresh keeps every page that was loaded", async () => {
  $(".list-scroll").dispatchEvent(new Event("scroll"))
  await until(() => rows().length === 60)
  const before = rows()
  box.mail.unshift(message(0, "Essay from today"))
  box.revision++
  expect(await watching(notice)).toEqual({ gone: [], shown: [] })
  expect(same(rows().slice(1), before)).toBe(true)
})

test("an open email is not loaded into the page again", async () => {
  for (const [at, what] of [[4, ".letter"], [5, "iframe"]]) {
    rows()[at].querySelector(".row-sender-name").click()
    const shown = await until(() => $(what))
    box.mail.unshift(message(0))
    box.revision++
    await notice()
    expect(box.calls).toContain("ReaderWithBodies")
    expect($(what) === shown).toBe(true)
    box.mail.shift()
    box.revision++
    await notice()
    press("Escape")
    expect(rows().length).toBe(40)
  }
})

test("an archived email waits for Undo, and does not come back while the provider is slow", async () => {
  let finish
  box.hold = new Promise((resolve) => { finish = resolve })
  const { key } = rows()[0].dataset, shown = () => rows().some((row) => row.dataset.key === key), archive = () => {
    const row = rows().find((other) => other.dataset.key === key)
    row.dispatchEvent(new PointerEvent("pointermove", { clientX: Math.random() * 999, bubbles: true }))
    row.querySelector('[aria-label="Archive"]').click()
  }
  archive()
  expect([shown(), toasts()]).toEqual([false, "ArchivedUndo"])
  $(".toast-action").click()
  expect([shown(), rows()[0].dataset.key]).toEqual([true, key])
  expect(box.calls).not.toContain("SubmitMail")
  archive()
  leave()
  await until(() => box.calls.includes("SubmitMail"))
  box.revision++
  await notice()
  expect(box.calls).toContain("View")
  expect(shown()).toBe(false)
  finish()
  await until(() => !box.mail.some((m) => m.id === "m1"))
  await notice()
  expect(shown()).toBe(false)
  expect(rows().length).toBe(40)
})

test("a message moves to another filter, for one or for several", async () => {
  press("ArrowDown")
  press("v")
  expect([...document.querySelectorAll(".menu-item")].map((item) => item.textContent)).toEqual(["Primary", "Transactions", "Updates", "Promotions"])
  document.querySelectorAll(".menu-item")[2].click()
  expect([rows()[0].textContent.includes("Essay 2"), toasts()]).toEqual([true, "Moved to UpdatesUndo"])
  rows()[0].querySelector(".row-check").click()
  rows()[2].querySelector(".row-check").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }))
  expect($(".selection-count").textContent).toBe("3 selected")
  press("e")
  expect([rows()[0].textContent.includes("Essay 5"), $(".selection-bar")]).toEqual([true, null])
  leave()
  await until(() => box.mail.length === 57)
  expect(box.mail.find((m) => m.id === "m1").category).toBe("Updates")
})

test("deleted emails reach the server together, and come back with one reason when the provider refuses", async () => {
  const before = rows().map((row) => row.dataset.key), wait = window.setTimeout
  let finish, commit
  window.setTimeout = (run, ms) => ms === 5000 ? (commit = run, 0) : wait(run, ms)
  try {
    for (const row of rows().slice(0, 3)) row.querySelector(".row-check").click()
    press("#")
  } finally { window.setTimeout = wait }
  expect([rows()[0].dataset.key, toasts()]).toEqual([before[3], "3 messages moved to TrashUndo"])
  Object.assign(box, { calls: [], refuse: "Couldn’t move 3 messages to Trash. Try again in a minute.", hold: new Promise((resolve) => { finish = resolve }) })
  commit()
  // None of them waits for the answer to another.
  await until(() => box.calls.filter((name) => name === "SubmitMail").length === 3)
  finish()
  await until(() => rows()[0].dataset.key === before[0])
  expect([rows().map((row) => row.dataset.key).join(), document.querySelectorAll(".toast").length, toasts()]).toEqual([before.join(), 1, box.refuse])
  expect(box.calls.filter((name) => name === "View").length).toBe(1)
})

test("a new message opens beside the mail, keeps its text and saves itself", async () => {
  press("c")
  const composer = await until(() => $(".composer.is-window")), body = $(".composer-text")
  expect(rows().length).toBe(40)
  type(body, "First line\nSecond line")
  type(label("To"), "new@example.org, lee")
  expect([label("To").value, $(".chip").textContent]).toEqual(["lee", "new@example.org"])
  await until(() => $(".people-choice"))
  press("Escape", label("To"))
  expect([$(".people-choice"), $(".composer") === composer]).toEqual([null, true])
  type(label("To"), "")
  $(".field-more").click()
  expect([$(".composer-text") === body, body.value, !!label("Bcc")]).toEqual([true, "First line\nSecond line", true])
  type(body, "First line\nSecond line\nThird line")
  box.revision++
  await notice()
  expect([$(".composer-text") === body, body.value]).toEqual([true, "First line\nSecond line\nThird line"])
  press("Escape", body)
  expect([$(".composer"), toasts()]).toEqual([null, "Saved in Drafts"])
  await until(() => box.drafts.size)
  await until(() => [...box.drafts.values()][0].fields.body.endsWith("Third line"))
  expect([...box.drafts.values()][0].fields.to).toEqual(["new@example.org"])
})

test("a message that nobody touched leaves nothing behind", async () => {
  rows()[4].querySelector(".row-sender-name").click()
  await until(() => $(".answers"))
  press("r")
  await until(() => box.drafts.size === 1)
  press("Escape", $(".composer-text"))
  await until(() => box.drafts.size === 0)
  expect([$(".composer"), !!$(".reader")]).toEqual([null, true])
})

test("sending waits for Undo and checks who it goes to", async () => {
  press("c")
  const send = () => press("Enter", $(".composer-text"), { metaKey: true })
  type($(".composer-text"), "Hello")
  send()
  expect($(".composer-error").textContent).toBe("Add someone in To first.")
  type(label("To"), "lee")
  send()
  expect($(".composer-error").textContent).toBe("“lee” isn’t a full address. It should look like name@example.com.")
  $(".chip-x").click()
  type(label("To"), "new@example.org")
  send()
  expect([$(".composer"), toasts()]).toEqual([null, "Sending…Undo"])
  await until(() => box.drafts.size)
  $(".toast-action").click()
  expect([$(".composer-text").value, $(".chip").textContent, box.sent.length]).toEqual(["Hello", "new@example.org", 0])
  send()
  await until(() => [...box.drafts.values()][0]?.fields.body === "Hello")
  await Bun.sleep(30)
  leave()
  await until(() => box.sent.length)
  expect([box.sent[0].fields.to, box.sent[0].fields.body]).toEqual([["new@example.org"], "Hello"])
})

test("a draft waits under the message it answers, with the quote folded", async () => {
  rows()[4].querySelector(".row-sender-name").click()
  await until(() => $(".answers"))
  press("a")
  await until(() => $(".composer .fold"))
  expect([...document.querySelectorAll(".composer .chip")].map((chip) => chip.textContent)).toEqual(["Lee Park", "Kim"])
  $(".composer .fold").click()
  expect(await until(() => $(".composer-quote")?.textContent)).toBe("On Mon, Lee wrote:HelloRemove quote")
  type($(".composer-text"), "Half an answer")
  press("Escape", $(".composer-text"))
  press("Escape")
  await until(() => [...box.drafts.values()][0]?.fields.body === "Half an answer")
  await until(() => rows()[4].querySelector(".row-draft"))
  rows()[4].querySelector(".row-sender-name").click()
  expect((await until(() => $(".composer.is-reply .composer-text"))).value).toBe("Half an answer")
})

test("an open draft follows another device, and a conflict keeps both versions", async () => {
  press("c")
  type($(".composer-text"), "From the laptop")
  const draft = await until(() => [...box.drafts.values()].find((d) => d.fields.body === "From the laptop"))
  Object.assign(draft, { revision: draft.revision + 1, fields: { ...draft.fields, body: "From the phone" } })
  box.revision++
  await notice()
  await until(() => $(".composer-text").value === "From the phone")
  Object.assign(draft, { revision: draft.revision + 1, fields: { ...draft.fields, body: "Phone again" } })
  type($(".composer-text"), "Laptop at the same time")
  press("Escape", $(".composer-text"))
  await until(() => [...box.drafts.values()].some((d) => d.fields.body === "Laptop at the same time"))
  expect([...box.drafts.values()].map((d) => d.fields.body).sort()).toEqual(["Laptop at the same time", "Phone again"])
  expect($(".composer")).toBe(null)
})

test("a few words become an email, and Undo brings back what was there", async () => {
  rows()[4].querySelector(".row-sender-name").click()
  await until(() => $(".answers"))
  press("d")
  const wish = await until(() => $(".wish-text"))
  let asked, answer
  box.write = (words) => { asked = words; return new Promise((resolve) => { answer = resolve }) }
  type(wish, "yes to 4:30")
  press("Enter", wish)
  await until(() => answer)
  expect([asked.instruction, asked.mode, asked.readers, $(".composer-tools .solid").disabled]).toEqual(["yes to 4:30", "Reply", ["Lee Park"], true])
  answer({ fault: { reason: "The model is busy. Try again in a moment." } })
  expect((await until(() => $(".wish-problem"))).textContent).toBe("The model is busy. Try again in a moment.")
  expect($(".wish-text").value).toBe("yes to 4:30")
  press("Enter", $(".wish-text"))
  await Bun.sleep(20)
  answer({ WrittenDraft: { subject: null, body: "Hi Lee,\n\n4:30 works." } })
  expect((await until(() => $(".arriving"))).textContent).toBe("Hi Lee,\n\n4:30 works.")
  await until(() => !$(".arriving"))
  expect([$(".composer-text").value, $(".wish")]).toEqual(["Hi Lee,\n\n4:30 works.", null])
  label("Undo draft").click()
  expect([$(".composer-text").value, $(".wish-text").value]).toEqual(["", "yes to 4:30"])
})

test("only unread mail is asked for until someone turns that off", async () => {
  box.mail[3].unread = true
  $(".is-switch").click()
  await until(() => rows().length === 1)
  expect(JSON.parse(localStorage.getItem("pigeon.web.prefs.v1")).unreadOnly).toBe(true)
  $(".is-switch").click()
  await until(() => rows().length === 40)
})
