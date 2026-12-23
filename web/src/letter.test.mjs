import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, expect, test } from "bun:test"

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: "https://pigeon.example/" })
afterAll(() => GlobalRegistrator.unregister())
const { isDesigned, previewOf, splitReply, wordsOf } = await import("./letter.ts")
const { parseEmail, sanitizeHtml } = await import("./sanitize.ts")

const html = (fragment) => {
  const box = document.createElement("div")
  box.append(fragment)
  return box.innerHTML
}
const body = (text) => parseEmail(text).body
const history = '<div class="gmail_quote"><div class="gmail_attr">On Sun, Lee wrote:</div><blockquote class="gmail_quote">Older</blockquote></div>'

test("a person’s letter sits on the page, a newsletter keeps its paper", () => {
  for (const letter of ["<p>Hi</p>", '<div dir="ltr" style="font-family:Arial;color:#222">Hi<br></div>' + history, '<p class="MsoNormal"><span style="font-size:11pt">Hi</span></p>', '<div>Hi<img src="https://x.example/open/1.gif" width="1" height="1"></div>'])
    expect(isDesigned(body(letter))).toBe(false)
  for (const designed of ["<table><tr><td>Sale</td></tr></table>", "<center>Sale</center>", '<img src="https://x.example/logo.png">', '<div style="max-width: 600px">Sale</div>', '<a style="background:#f00" href="https://x.example">Buy</a>'])
    expect(isDesigned(body(designed))).toBe(true)
})

test("a letter loses its fonts and colors, and nothing from the email itself reaches the page", () => {
  const { text } = wordsOf(body(`<h1 onclick="x()" style="color:red">Hello</h1><p class="x">One <b id="app">two</b> <a href="https://a.example/x" onclick="x()">link</a>
    <a href="javascript:alert(1)">bad</a></p><script>alert(1)</script><style>p{}</style><div style="display:none">hidden</div><ul><li>a</li></ul><p><br></p>`), true)
  const shown = html(text)
  expect(shown).toContain("<h3>Hello</h3>")
  expect(shown).toContain('<a href="https://a.example/x" target="_blank" rel="noopener noreferrer nofollow">link</a>')
  expect(shown).toContain("<strong>two</strong>")
  expect(shown).not.toMatch(/style|class|id=|onclick|javascript|alert|hidden|<p><br><\/p>$/)
})

test("everything under a reply is folded away, except in a forward", () => {
  const reply = wordsOf(body("<div>Works for me</div><br>" + history), true)
  expect([reply.text.textContent.trim(), reply.earlier.textContent]).toEqual(["Works for me", "On Sun, Lee wrote:Older"])
  expect(wordsOf(body("<div>Works for me</div>" + history), false).earlier).toBe(null)
  const forward = wordsOf(body('<div>See below</div><div class="gmail_quote">---------- Forwarded message ---------<br>From: Lee</div>'), true)
  expect([forward.earlier, forward.text.textContent]).toEqual([null, "See below---------- Forwarded message ---------From: Lee"])
  // Outlook marks where the history starts. All that follows belongs to it.
  const outlook = wordsOf(body('<p>Yes</p><div id="appendonsend"></div><hr><div id="divRplyFwdMsg">From: Lee</div><p>Older</p>'), true)
  expect([outlook.text.textContent, outlook.earlier.textContent]).toEqual(["Yes", "From: LeeOlder"])
  // A message that is only a quote is shown.
  expect(wordsOf(body(history), true).text.textContent).toContain("Older")
})

test("designed mail folds its history too, and its tables keep their shape", () => {
  const { fragment, hasEarlier } = sanitizeHtml(`<table><tr><td>Hi</td></tr></table>${history}`, false, true)
  expect(hasEarlier).toBe(true)
  expect([...fragment.querySelectorAll(".pigeon-earlier")].map((node) => node.textContent)).toEqual(["On Sun, Lee wrote:Older"])
  const cells = sanitizeHtml('<table><tr><td>Hi</td><td id="appendonsend">x</td><td>y</td></tr></table>', false, true).fragment
  expect([...cells.querySelectorAll("tr > td")].map((cell) => [cell.textContent, cell.classList.contains("pigeon-earlier")])).toEqual([["Hi", false], ["x", true], ["y", true]])
  expect(sanitizeHtml(history, false, false).hasEarlier).toBe(false)
})

test("plain text is split where the conversation starts", () => {
  for (const [source, text, earlier] of [
    ["Yes\n\nOn Sun, Dec 13, 2026 at 2:09 PM A Very Long Name <name@example.org>\nwrote:\n> Hi", "Yes", "On Sun, Dec 13, 2026 at 2:09 PM A Very Long Name <name@example.org>\nwrote:\n> Hi"],
    ["Yes\n> Hi\n>\n> Lee", "Yes", "> Hi\n>\n> Lee"],
    ["> Is it done?\nYes\n> And this?\nAlso", "> Is it done?\nYes\n> And this?\nAlso", ""],
    ["Yes\n-----Original Message-----\nHi", "Yes", "-----Original Message-----\nHi"],
    ["On Monday I wrote: nothing", "On Monday I wrote: nothing", ""],
  ]) expect(splitReply(source)).toEqual({ text, earlier })
})

test("previews leave out links, picture names, padding and the reply underneath", () => {
  for (const [raw, subject, shown] of [
    ["Hi Morgan and team<mailto:team@northstar.example>, wanted to", "", "Hi Morgan and team, wanted to"],
    ["Yes, that works! On Sun, Dec 20, 2026 at 6:30 PM Morgan", "", "Yes, that works!"],
    ["[image: Logo] Sale\u200c\u00ad today", "", "Sale today"],
    ["Your receipt | Thanks for ordering", "Your receipt", "Thanks for ordering"],
    ["Read it (https://example.org/a?b=c", "", "Read it"],
  ]) expect(previewOf(raw, subject)).toBe(shown)
})

test("a hostile email is read quickly", () => {
  const started = performance.now()
  previewOf("[image ".repeat(20000) + "<mailto:".repeat(20000))
  splitReply("On ".repeat(50000) + "\n" + "> x\n".repeat(20000) + "end")
  expect(performance.now() - started).toBeLessThan(1500)
})
