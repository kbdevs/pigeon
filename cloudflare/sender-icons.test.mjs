import test from "node:test"
import assert from "node:assert/strict"
import { iconResponse, isPersonal, realAddress, senderDomain, senderIcon } from "./sender-icons.mjs"

test("sender domains strip subdomains and reject shared or invalid domains", () => {
  assert.equal(senderDomain("noreply@news.mail.example.co.uk"), "example.co.uk")
  assert.equal(senderDomain("noreply@not-google.com.attacker.org"), "attacker.org")
  assert.equal(senderDomain("noreply@gmail.com"), "gmail.com")
  assert.equal(senderDomain("display name <x@example.test>"), null)
  assert.equal(senderDomain("x@127.0.0.1"), null)
})

test("mail through Hide My Email counts as mail from the real sender", () => {
  for (const [address, real, domain, personal] of [
    ["sales_at_example-shop_com_x7k2m9p4@icloud.com", "sales@example-shop.com", "example-shop.com", false],
    ["the.person_at_mail_northstar_co_uk_iwkd9485nfisu8_62a85f4e@icloud.com", "the.person@mail.northstar.co.uk", "northstar.co.uk", false],
    ["look_at_me_at_northstar_io_ab12cd34ef@privaterelay.appleid.com", "look_at_me@northstar.io", "northstar.io", false],
    ["jo_at_gmail_com_ab12cd34ef@private.icloud.com", "jo@gmail.com", "gmail.com", true],
  ]) assert.deepEqual([realAddress(address), senderDomain(address), isPersonal(address)], [real, domain, personal])
  for (const address of ["dana@icloud.com", "meet_at_noon_today@icloud.com", "look_at_my_photos_please@icloud.com"])
    assert.deepEqual([realAddress(address), isPersonal(address)], [address, true], "a name a person chose")
  assert.equal(realAddress("a_at_b_com_ab12cd34ef@northstar.com"), "a_at_b_com_ab12cd34ef@northstar.com", "only Apple rewrites senders")
  assert.deepEqual([realAddress(null), realAddress(undefined), isPersonal(null)], [null, undefined, false])
  assert.equal(senderIcon({ id: "hidden", address: "sales_at_example-shop_com_x7k2m9p4@icloud.com" }), "/api/sender-icon/hidden")
  assert.equal(senderIcon({ address: "receipt_at_apple_com_x7k2m9p4@icloud.com", sender: "Apple" }), "/sender-icons/apple.png")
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

function jpeg(side = 128) {
  // Start of image, one APP0 segment to skip, then a baseline frame header.
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, side >> 8, side & 255, side >> 8, side & 255, 1, 1, 17, 0])
}

test("a brand whose favicon is a JPEG still shows its icon", async () => {
  const row = { id: "offline-icon-jpeg", address: "sender@offline-icon-jpeg.org" }
  const good = await iconResponse(row, async () => new Response(jpeg(), { headers: { "content-type": "image/jpeg" } }))
  assert.equal(good.status, 200)
  assert.equal(good.headers.get("content-type"), "image/jpeg")
  assert.deepEqual(new Uint8Array(await good.arrayBuffer()), jpeg())
  const huge = { id: "offline-icon-huge", address: "sender@offline-icon-huge.org" }
  const bad = await iconResponse(huge, async () => new Response(jpeg(4096), { headers: { "content-type": "image/jpeg" } }))
  assert.equal(bad.status, 404)
})

test("favicon handling rejects oversized, unsupported, malformed, and overlong bodies", async () => {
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
