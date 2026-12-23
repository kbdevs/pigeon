import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, expect, test } from "bun:test"

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: "https://pigeon.example/" })
afterAll(() => GlobalRegistrator.unregister())
const { el, kept, memo, patch } = await import("./dom.ts")

const page = (node) => {
  document.body.replaceChildren(el("main"))
  return patch(document.body.firstChild, node)
}
const row = (key, text = key, onClick) => el("div", { class: "row", dataset: { key }, onClick }, el("img", { src: `/${key}.png` }), text)

test("a refresh keeps the rows that are still there", () => {
  const list = page(el("div", { class: "list" }, row("a"), row("b"), row("c")))
  const [a, b, c] = list.children
  const pictures = [...list.querySelectorAll("img")]
  patch(list, el("div", { class: "list" }, row("new"), row("a"), row("c", "changed")))
  expect([...list.children].map((node) => node.dataset.key)).toEqual(["new", "a", "c"])
  expect(list.children[1] === a && list.children[2] === c).toBe(true)
  expect(list.children[2].textContent).toBe("changed")
  expect(b.isConnected).toBe(false)
  expect(a.firstChild === pictures[0] && c.firstChild === pictures[2]).toBe(true)
  // Another order moves rows and builds none.
  patch(list, el("div", { class: "list" }, row("c"), row("new"), row("a")))
  expect(list.children[0] === c && list.children[2] === a).toBe(true)
})

test("a kept element runs the newest handler, once, and none that is gone", () => {
  const ran = []
  const old = page(el("div", null, el("button", { onClick: () => ran.push("old"), onKeydown: () => ran.push("key") }, "Star")))
  const button = old.firstChild
  for (const name of ["second", "third"]) patch(old, el("div", null, el("button", { onClick: () => ran.push(name) }, "Star")))
  expect(old.firstChild === button).toBe(true)
  button.click()
  button.dispatchEvent(new KeyboardEvent("keydown"))
  expect(ran).toEqual(["third"])
})

test("typed text stays until the page asks for something else", () => {
  const form = (query, body, on) => el("form", null, el("input", { type: "search", value: query }), el("textarea", { value: body }),
    el("input", { type: "checkbox", checked: on }))
  const old = page(form("lee", "", false))
  const [search, body, box] = old.children
  search.value = "lee hello"
  body.value = "First line\nSecond line"
  box.checked = true
  search.focus()
  patch(old, form("lee", "", false))
  expect([search.value, body.value, box.checked]).toEqual(["lee hello", "First line\nSecond line", true])
  // The draft remembers what was typed and hands it back.
  patch(old, form("lee", "First line\nSecond line", true))
  expect([search.value, body.value, box.checked]).toEqual(["lee hello", "First line\nSecond line", true])
  patch(old, form("kim", "Another draft", false))
  expect([search.value, body.value, box.checked]).toEqual(["kim", "Another draft", false])
  expect(document.activeElement === search).toBe(true)
})

test("what an extension adds to a text field stays", () => {
  const bar = (count, note) => el("div", { class: "bar" }, el("i"), el("input", { type: "search", value: "lee" }), el("span", { class: "count" }, count), note)
  const old = page(bar("Searching…")), [, field, count] = old.children
  const theirs = document.createElement("button")
  field.after(theirs)
  field.setAttribute("style", "padding-right: 20px")
  field.dataset.helper = "1"
  field.focus()
  patch(old, bar("27 results", el("b", null, "New")))
  expect([...old.children].map((node) => node.localName)).toEqual(["i", "input", "button", "span", "b"])
  expect(old.children[2] === theirs && old.children[3] === count && count.textContent === "27 results").toBe(true)
  expect([field.getAttribute("style"), field.dataset.helper, document.activeElement === field]).toEqual(["padding-right: 20px", "1", true])
  // Anywhere else, the page shows what it should and nothing more.
  const list = page(el("div", null, el("p", null, "One")))
  list.append(document.createElement("font"))
  expect(patch(list, el("div", null, el("p", null, "One"))).children.length).toBe(1)
})

test("a memo is only replaced when it is made from something else", () => {
  const message = (html, images) => el("article", null, memo(el("div", { title: html }), html, images))
  const old = page(message("<p>Hi</p>", false)), frame = old.firstChild
  frame.setAttribute("style", "height: 300px")
  patch(old, message("<p>Hi</p>", false))
  expect(old.firstChild === frame).toBe(true)
  expect(frame.getAttribute("style")).toBe("height: 300px")
  patch(old, message("<p>Hi</p>", true))
  expect(old.firstChild === frame).toBe(false)
})

test("whatever the page was, it ends up as the new one", () => {
  let seed = 7
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n
  const tree = (depth) => {
    const keys = ["a", "b", "c", "d", "e", "f"].filter(() => random(2)).sort(() => random(3) - 1)
    const children = depth && [
      ...keys.map((key) => el(["div", "section"][random(2)], { class: "row", dataset: { key } }, tree(depth - 1))),
      ...Array.from({ length: random(4) }, () => [() => `text ${random(3)}`, () => el("span", { title: random(2) ? "t" : null }, String(random(5))), () => tree(depth - 1)][random(3)]()),
    ].sort(() => random(3) - 1)
    return el(["div", "p"][random(2)], { class: ["list", "list is-on", ""][random(3)], hidden: !random(3) }, ...(children || []))
  }
  for (let i = 0; i < 400; i++) {
    const old = page(tree(3)), next = tree(3), wanted = next.outerHTML
    expect(patch(old, next).outerHTML).toBe(wanted)
    expect(document.body.childNodes.length).toBe(1)
  }
}, 30_000)

test("what is expensive to build is built once", () => {
  let built = 0
  const message = (html, title) => el("article", null, el("h1", null, title), kept("m1:paper", [html], () => { built++; return el("section", { class: "paper" }, html) }))
  const old = page(message("Hi", "One")), paper = old.lastChild
  patch(old, message("Hi", "Two"))
  expect([built, old.lastChild === paper, old.textContent]).toEqual([1, true, "TwoHi"])
  patch(old, message("Bye", "Two"))
  expect([built, old.textContent]).toEqual([2, "TwoBye"])
  // Another page needs one of its own again.
  page(el("p", null, "Elsewhere"))
  page(message("Bye", "Two"))
  expect(built).toBe(3)
})
