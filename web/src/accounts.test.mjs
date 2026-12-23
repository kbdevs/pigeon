// Accounts and files, on the whole page against an invented mailbox
import { beforeEach, expect, test } from "bun:test"
import { $, box, label, leave, notice, press, rows, start, startOver, toasts, type, until } from "./mailbox.fixture.mjs"

await start()
beforeEach(startOver)

const named = (text, all = "button") => [...document.querySelectorAll(all)].find((node) => node.textContent.trim() === text)
const settings = async () => {
  press(",", window, { metaKey: true })
  named("Accounts").click()
  await until(() => $("#owner-name"))
}
const addresses = () => [...document.querySelectorAll(".set-account bdi")].map((node) => node.textContent)
const submit = () => $("#renew-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))

test("a new app password goes in right next to the warning", async () => {
  Object.assign(box.accounts[1], { trouble: "The app password stopped working", needs_sign_in: true, provider: "icloud" })
  box.revision++
  await notice()
  await settings()
  const [healthy, broken] = document.querySelectorAll(".set-account")
  expect([healthy.querySelector(".set-renew"), broken.querySelector(".set-trouble").textContent]).toEqual([null, "The app password stopped working"])
  broken.querySelector(".set-renew").click()
  await until(() => document.activeElement?.id === "renew-password")
  expect($("#renew-form a").textContent).toBe("Create an Apple app-specific password")

  const posted = []
  box.post = (body) => { posted.push(body); return Response.json({ error: "The provider didn’t accept this app password. Create a new one and try again." }, { status: 422 }) }
  type($("#renew-password"), "wrong")
  submit()
  expect((await until(() => $("#renew-form .set-problem"))).textContent).toBe("The provider didn’t accept this app password. Create a new one and try again.")
  // What was typed stays, also when mail arrives in the meantime.
  box.revision++
  await notice()
  expect($("#renew-password").value).toBe("wrong")
  box.post = (body) => {
    posted.push(body)
    Object.assign(box.accounts[1], { trouble: null, needs_sign_in: false })
    return Response.json({ ok: true, updated: true })
  }
  type($("#renew-password"), "right")
  submit()
  await until(() => !$("#renew-form"))
  expect(posted).toEqual(["wrong", "right"].map((password) => ({ provider: "icloud", address: "work@northstar.example", password })))
  expect([toasts(), $(".set-trouble")]).toEqual(["New app password saved", null])
})

test("a removed account leaves at once, comes back with Undo, and is gone for good after that", async () => {
  await settings()
  const remove = () => {
    label("More for work@northstar.example").click()
    named("Remove account", ".menu-item").click()
  }
  remove()
  expect([addresses(), toasts()]).toEqual([["me@example.org"], "work@northstar.example removedUndo"])
  // The server still has it, and says so in every answer.
  box.revision++
  await notice()
  expect(addresses()).toEqual(["me@example.org"])
  $(".toast-action").click()
  await until(() => addresses().length === 2)
  expect(box.calls).not.toContain("RemoveAccount")

  box.refuse = "This item changed. Refresh and try again."
  let commit
  const wait = window.setTimeout, soon = () => { window.setTimeout = (run, ms) => ms === 5000 ? (commit = run, 0) : wait(run, ms); try { remove() } finally { window.setTimeout = wait } }
  soon()
  commit()
  await until(() => addresses().length === 2)
  expect(toasts()).toBe("This item changed. Refresh and try again.")
  box.refuse = null
  soon()
  commit()
  await until(() => box.accounts.length === 1)
  await notice()
  expect(addresses()).toEqual(["me@example.org"])
})

test("the name of the owner saves itself, and stays in the field if it can’t", async () => {
  await settings()
  const field = $("#owner-name"), save = (name) => { field.focus(); type(field, name); field.blur() }
  save(" Kim Lee ")
  await until(() => toasts() === "Name saved")
  expect(box.name).toBe("Kim Lee")
  box.refuse = "Use up to 100 letters for your name."
  save("Kim L.")
  await until(() => toasts() === box.refuse)
  expect([box.name, $("#owner-name").value]).toEqual(["Kim Lee", "Kim L."])
})

const pdf = { id: "0", name: "thesis.pdf", mime: "application/pdf", size: 3_000_000, downloadable: true, cached: false, inline: false }
const openFirst = async () => {
  rows()[4].querySelector(".row-sender-name").click()
  return until(() => $(".message .file"))
}

test("a large file shows how much of it is here, and says why it did not come", async () => {
  box.files = [pdf]
  const saved = [], click = HTMLAnchorElement.prototype.click, link = URL.createObjectURL
  HTMLAnchorElement.prototype.click = function () { if (this.download) saved.push(this.download); else click.call(this) }
  URL.createObjectURL = (blob) => { saved.push([blob.size, blob.type]); return "blob:x" }
  try {
    const file = await openFirst()
    let send, asked
    box.post = (body) => { asked = body; return new Response(new ReadableStream({ start(controller) { send = controller } }), { headers: { "Content-Type": "application/octet-stream" } }) }
    file.click()
    await until(() => send)
    expect(asked).toEqual({ key: { account: "a", id: "m5" }, part: "0" })
    expect($(".file").disabled).toBe(true)
    await Bun.sleep(130)
    send.enqueue(new Uint8Array(1_500_000))
    expect((await until(() => $(".file-size").textContent === "50%" && $(".file-bar"))).getAttribute("aria-valuenow")).toBe("50")
    send.enqueue(new Uint8Array(1_490_000))
    send.close()
    await until(() => saved.length === 2)
    expect(saved).toEqual([[2_990_000, "application/pdf"], "thesis.pdf"])
    await until(() => $(".file-size").textContent === "2.9 MB")

    box.post = () => Response.json({ fault: { reason: "The app password stopped working." } }, { status: 409 })
    $(".message .file").click()
    await until(() => toasts() === "The app password stopped working.")
    box.post = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(9)); controller.error(new Error("lost")) } }), { headers: { "Content-Type": "application/octet-stream" } })
    $(".message .file").click()
    await until(() => toasts() === "Couldn’t download “thesis.pdf”. Try again.")
    expect(saved.length).toBe(2)
  } finally { Object.assign(HTMLAnchorElement.prototype, { click }); URL.createObjectURL = link }
})

test("forwarded files are on the page before the server has them", async () => {
  box.files = [pdf]
  await openFirst()
  let finish
  box.hold = new Promise((resolve) => { finish = resolve })
  press("f")
  const card = await until(() => $(".composer .file"))
  expect(card.textContent).toBe("thesis.pdfAdding…")
  finish()
  await until(() => $(".composer .file-x"))
  expect([...document.querySelectorAll(".composer .file")].map((node) => node.textContent)).toEqual(["thesis.pdf2.9 MB"])
  press("Escape", $(".composer-text"))

  box.refuse = "Pigeon couldn’t load the files of this message. Try again."
  press("f")
  await until(() => $(".composer-error"))
  expect([$(".composer-error").textContent, $(".composer .file").textContent]).toEqual([box.refuse, "thesis.pdfNot added"])
  leave()
})
