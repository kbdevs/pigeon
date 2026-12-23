import { expect, test } from "bun:test"
import { validSenderIconPath } from "./avatar.ts"
import { mailPreview } from "./mailDisplay.ts"
import { emailFrameDocument, safeInlineStyle } from "../sanitize.ts"

test("sender icon paths accept only local icon paths", () => {
  expect(validSenderIconPath("/sender-icons/apple.png")).toBe(true)
  expect(validSenderIconPath("/sender-icons/a-1.png")).toBe(true)
  expect(validSenderIconPath("/api/sender-icon/01234567-89ab-cdef-0123-456789abcdef")).toBe(true)
  for (const path of [
    null,
    undefined,
    "https://example.org/icon.png",
    "//example.org/icon.png",
    "/sender-icons/A.png",
    "/sender-icons/.png",
    "/sender-icons/a_b.png",
    "/sender-icons/a.png?size=2",
    "/api/sender-icon/01234567-89AB-cdef-0123-456789abcdef",
    "/api/sender-icon/not-a-uuid",
  ]) expect(validSenderIconPath(path)).toBe(false)
})

test("previews shorten web addresses and preserve nearby text", () => {
  const link = "https://docs.example.org/" + "x".repeat(1000)
  expect(mailPreview(`See (${link}), then https://example.org/?code=7.`))
    .toBe("See (docs.example.org/…), then example.org/….")
  const short = "Send https://example.org/help to lee@example.org."
  expect(mailPreview(short)).toBe(short)
})

test("inline message styles keep formatting and reject resource loads", () => {
  expect(safeInlineStyle("color: #333; font-size: 18px; text-align: center"))
    .toBe("color: #333;font-size: 18px;text-align: center")
  expect(safeInlineStyle("background-image: url(https://tracker.test/pixel); color: red"))
    .toBe("color: red")
  expect(safeInlineStyle("width: expression(alert(1)); behavior: url(x); -moz-binding: url(x)"))
    .toBe("")
})

test("email frame policy blocks remote content and scripts but keeps embedded images", () => {
  const doc = emailFrameDocument
  expect(doc).toContain("default-src 'none'")
  expect(doc).toContain("img-src data:")
  expect(doc).not.toContain("https:")
  expect(doc).not.toContain("script-src")
})
