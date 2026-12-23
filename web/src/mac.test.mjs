// The same page inside the Mac app
import { beforeEach, expect, test } from "bun:test"
import { $, answers, box, press, rows, start, startOver, toasts, type, until } from "./mailbox.fixture.mjs"

const asked = []
window.webkit = { messageHandlers: { pigeon: { postMessage: async (message) => { asked.push(message.do) } } } }
await start()
beforeEach(async () => {
  await startOver()
  asked.length = 0
})

const write = async (to, text) => {
  window.pigeon.run("c")
  type(await until(() => $(".composer .people-input")), to + " ")
  type($(".composer-text"), text)
}

test("every command in the Mac app’s menus does something here", async () => {
  const menus = await Bun.file(new URL("../../apple/Sources/Mac/Menus.swift", import.meta.url)).text()
  const commands = [...menus.matchAll(/\brun\("[^"]+", "([^"]+)"/g)].map((match) => match[1])
  expect(commands.length).toBeGreaterThan(18)
  for (const command of commands) {
    rows()[0]?.click()
    await until(() => $(".reader-subject"))
    window.pigeon.run(command)
    expect([command, toasts()]).not.toEqual([command, "Select a message first"])
    await startOver()
  }
  window.pigeon.run("nonsense")
  expect(toasts()).toBe("Select a message first")
})

test("the app may quit once everything is sent and saved", async () => {
  await write("lee@example.org", "On my way")
  press("Enter", $(".composer-text"), { metaKey: true })
  await write("kim@example.org", "Half a thought")
  expect([box.sent.length, window.pigeon.resting()]).toEqual([0, false])
  expect(await window.pigeon.finish()).toBe(true)
  expect(box.sent.map((draft) => draft.fields.body)).toEqual(["On my way"])
  expect([...box.drafts.values()].map((draft) => draft.fields.body)).toEqual(["Half a thought"])
})

test("the app stays open when a message can’t go out", async () => {
  const { SendDraft } = answers
  answers.SendDraft = () => ({ fault: { reason: "The server refused it." } })
  await write("lee@example.org", "Hello")
  press("Enter", $(".composer-text"), { metaKey: true })
  expect(await window.pigeon.finish()).toBe(false)
  answers.SendDraft = SendDraft
  expect([$(".composer-text").value, $(".composer-error").textContent, box.sent.length]).toEqual(["Hello", "The server refused it.", 0])
})

test("an empty part of the bar moves the window, a button does not", () => {
  const click = (on, detail = 1) => on.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientY: 20, detail }))
  click($(".bar-gap"))
  click($(".bar-gap"), 2)
  click($(".search-btn"))
  click($(".mail-row"))
  expect(asked).toEqual(["drag", "zoom"])
})
