import test from "node:test"
import assert from "node:assert/strict"
import { iconResponse, senderDomain, senderIcon } from "./sender-icons.mjs"

test("sender domains strip subdomains and reject shared or invalid domains", () => {
  assert.equal(senderDomain("noreply@news.mail.example.co.uk"), "example.co.uk")
  assert.equal(senderDomain("noreply@not-google.com.attacker.org"), "attacker.org")
  assert.equal(senderDomain("noreply@gmail.com"), "gmail.com")
  assert.equal(senderDomain("display name <x@example.test>"), null)
  assert.equal(senderDomain("x@127.0.0.1"), null)
})

test("known brands match their real registrable domain and other senders use a generic icon", () => {
  assert.equal(senderIcon({ address: "receipt@shop.apple.com", sender: "Apple" }), "/sender-icons/apple.png")
  assert.equal(senderIcon({ address: "testflight+build@apple.com", sender: "Apple" }), "/sender-icons/testflight.png")
  assert.equal(senderIcon({ address: "noreply@example.google.com", sender: "Google" }), "/sender-icons/google.png")
  assert.equal(senderIcon({ address: "noreply@google.com.attacker.org", id: "brand-lookalike" }), "/api/sender-icon/brand-lookalike")
  assert.equal(senderIcon({ address: "noreply@gmail.com", id: "shared-mail" }), null)
  assert.equal(senderIcon({ address: "broken", id: "invalid" }), null)
})

function png(size = 33) {
  const bytes = new Uint8Array(size)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, 0x89504e47)
  view.setUint32(4, 0x0d0a1a0a)
  view.setUint32(8, 13)
  view.setUint32(12, 0x49484452)
  view.setUint32(16, 128)
  view.setUint32(20, 128)
  return bytes
}

test("favicon requests use the stripped registrable domain and return bounded PNG bytes", async () => {
  const row = { id: "offline-icon-one", address: "private-user@cdn.shop.example.co.uk" }
  let requestUrl
  const bytes = png()
  const response = await iconResponse(row, async url => {
    requestUrl = new URL(url)
    return new Response(bytes, { headers: { "content-type": "image/png", "content-length": String(bytes.length) } })
  })
  assert.equal(requestUrl.origin, "https://t3.gstatic.com")
  assert.equal(requestUrl.pathname, "/faviconV2")
  assert.equal(requestUrl.searchParams.get("url"), "https://example.co.uk")
  assert.doesNotMatch(requestUrl.href, /private-user|cdn\.shop/)
  assert.equal(response.status, 200)
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes)
  assert.equal(response.headers.get("content-type"), "image/png")
})

test("favicon handling rejects oversized, non-PNG, malformed, and overlong bodies", async () => {
  const row = { id: "offline-icon-two", address: "sender@offline-icon-two.org" }
  const invalid = [
    new Response(png(), { headers: { "content-type": "text/html" } }),
    new Response(png(), { headers: { "content-type": "image/png", "content-length": "65537" } }),
    new Response(new Uint8Array(32), { headers: { "content-type": "image/png" } }),
  ]
  for (const response of invalid) {
    const result = await iconResponse(row, async () => response)
    assert.equal(result.status, 404)
  }
  const tooLarge = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(65536))
      controller.enqueue(new Uint8Array(1))
      controller.close()
    },
  })
  const result = await iconResponse(row, async () => new Response(tooLarge, { headers: { "content-type": "image/png" } }))
  assert.equal(result.status, 404)
})
