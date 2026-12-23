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
  assert.equal(realAddress("a_at_b_com_ab12cd34ef@northstar.example"), "a_at_b_com_ab12cd34ef@northstar.example", "only Apple rewrites senders")
  assert.deepEqual([realAddress(null), realAddress(undefined), isPersonal(null)], [null, undefined, false])
  assert.equal(senderIcon({ id: "hidden", address: "sales_at_example-shop_com_x7k2m9p4@icloud.com" }), "/api/sender-icon/hidden")
  assert.equal(senderIcon({ address: "receipt_at_apple_com_x7k2m9p4@icloud.com", sender: "Apple" }), "/sender-icons/apple.png")
})

test("known brands match their real registrable domain and other senders use a generic icon", () => {
  assert.equal(senderIcon({ address: "receipt@shop.apple.com", sender: "Apple" }), "/sender-icons/apple.png")
  assert.equal(senderIcon({ address: "testflight+build@apple.com", sender: "Apple" }), "/sender-icons/testflight.png")
  assert.equal(senderIcon({ address: "noreply@example.google.com", sender: "Google" }), "/sender-icons/google.png")
  assert.equal(senderIcon({ address: "feedback@slack.com", sender: "Slack" }), "/sender-icons/slack.png")
  assert.equal(senderIcon({ address: "noreply@google.com.attacker.org", id: "brand-lookalike" }), "/api/sender-icon/brand-lookalike")
  assert.equal(senderIcon({ address: "noreply@gmail.com", id: "shared-mail" }), null)
  assert.equal(senderIcon({ address: "broken", id: "invalid" }), null)
})

function png(size = 33, side = 128) {
  const bytes = new Uint8Array(size)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, 0x89504e47)
  view.setUint32(4, 0x0d0a1a0a)
  view.setUint32(8, 13)
  view.setUint32(12, 0x49484452)
  view.setUint32(16, side)
  view.setUint32(20, side)
  return bytes
}

test("favicon requests use the stripped registrable domain and return bounded PNG bytes", async () => {
  const row = { id: "offline-icon-one", address: "private-user@cdn.shop.example.co.uk" }
  let requestUrl
  const bytes = png()
  const response = await iconResponse(row, "image/png", async url => {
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
  const good = await iconResponse(row, "image/png", async () => new Response(jpeg(), { headers: { "content-type": "image/jpeg" } }))
  assert.equal(good.status, 200)
  assert.equal(good.headers.get("content-type"), "image/jpeg")
  assert.deepEqual(new Uint8Array(await good.arrayBuffer()), jpeg())
  const huge = { id: "offline-icon-huge", address: "sender@offline-icon-huge.org" }
  const bad = await iconResponse(huge, "image/png", async () => new Response(jpeg(4096), { headers: { "content-type": "image/jpeg" } }))
  assert.equal(bad.status, 404)
})

test("favicon handling rejects oversized, unsupported, malformed, and overlong bodies", async () => {
  const row = { id: "offline-icon-two", address: "sender@offline-icon-two.org" }
  const invalid = [
    new Response(png(), { headers: { "content-type": "text/html" } }),
    new Response(png(), { headers: { "content-type": "image/png", "content-length": "262145" } }),
    new Response(new Uint8Array(32), { headers: { "content-type": "image/png" } }),
  ]
  for (const [i, response] of invalid.entries()) {
    const result = await iconResponse({ ...row, address: `sender@offline-icon-two-${i}.org` }, "image/png", async () => response)
    assert.equal(result.status, 404)
  }
  const tooLarge = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(262144))
      controller.enqueue(new Uint8Array(1))
      controller.close()
    },
  })
  const result = await iconResponse(row, "image/png", async () => new Response(tooLarge, { headers: { "content-type": "image/png" } }))
  assert.equal(result.status, 404)
})

// A web of its own: every address that may be asked, and what it answers.
const web = pages => {
  const asked = []
  return { asked, fetcher: async (url, init) => {
    asked.push(String(url))
    assert.equal(init.headers?.cookie, undefined)
    const found = Object.entries(pages).find(([start]) => String(url).startsWith(start))?.[1]
    if (!found) return new Response(null, { status: 404 })
    const [type, body] = found
    return new Response(body, { headers: { "content-type": type } })
  } }
}
const dns = "https://cloudflare-dns.com/", google = "https://t3.gstatic.com/"
const record = text => ["application/dns-json", JSON.stringify({ Answer: [{ data: text.match(/.{1,60}/g).map(part => `"${part}"`).join(" ") }] })]
const logo = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 9 9"><defs><path id="p" d="M0 0h9v9z"/></defs><use xlink:href="#p" fill="url(#g)"/></svg>'
const all = "image/svg+xml, image/png, image/jpeg"

test("a brand with a verified logo shows it, and the iPhone app gets a picture instead", async () => {
  const { asked, fetcher } = web({ [dns]: record("v=BIMI1; l=https://brand-one.org/logo.svg; a=https://brand-one.org/proof.pem;"), "https://brand-one.org/logo.svg": ["image/svg+xml", logo], [google]: ["image/png", png(33, 180)] })
  const row = { id: "x", address: "someone@mail.brand-one.org" }
  const drawn = await iconResponse(row, all, fetcher)
  assert.deepEqual([drawn.status, drawn.headers.get("content-type"), await drawn.text()], [200, "image/svg+xml", logo])
  assert.match(drawn.headers.get("content-security-policy"), /default-src 'none'.*sandbox/)
  assert.equal(new URL(asked[0]).searchParams.get("name"), "default._bimi.brand-one.org")
  const phone = await iconResponse(row, "image/png, image/jpeg", fetcher)
  assert.equal(phone.headers.get("content-type"), "image/png")
  assert.equal(asked.length, 3, "a large icon needs no visit to the website")
  await iconResponse(row, all, fetcher)
  assert.equal(asked.length, 3, "each answer is remembered")
  assert.doesNotMatch(asked.join(), /someone|mail\.brand-one/)
})

test("a logo without a certificate, or with anything but a drawing in it, is not shown", async () => {
  const bad = ["<script>alert(1)</script>", '<image href="https://tracker.example/x.png"/>', '<rect onload="x()"/>', '<a href="https://example.org"><path/></a>', "<style>@import 'x'</style>", '<rect fill="url(https://example.org/x)"/>', "<foreignObject/>"]
    .map(part => ["v=BIMI1; l=https://brand.example/logo.svg; a=https://brand.example/proof.pem", logo.replace("<defs>", part + "<defs>")])
  const cases = [["v=BIMI1; l=https://brand.example/logo.svg; a=;", logo], ["v=BIMI1; l=https://brand.example/logo.svg", logo], ["v=BIMI1; l=http://brand.example/logo.svg; a=https://brand.example/p.pem", logo],
    ["v=BIMI1; l=https://brand.example/logo.svg; a=https://brand.example/p.pem", "<html></html>"], ["v=spf1 -all", logo], ...bad]
  for (const [i, [text, drawing]] of cases.entries()) {
    const { fetcher } = web({ [dns]: record(text), "https://brand.example/logo.svg": ["image/svg+xml", drawing], [google]: ["image/png", png(33, 180)] })
    assert.equal((await iconResponse({ id: "x", address: `a@brand-two-${i}.org` }, all, fetcher)).headers.get("content-type"), "image/png", text + drawing.slice(0, 120))
  }
})

test("a small icon is replaced by the one the website made for home screens", async () => {
  const page = links => ["text/html; charset=utf-8", `<!doctype html><head>${links}</head><body>${"x".repeat(300000)}`]
  for (const [i, [links, file, side]] of [
    ['<link rel="icon" sizes="32x32" href="/small.png"><link sizes="180x180" rel="apple-touch-icon" href="https://cdn.example/touch.png?a=1&amp;b=2">', "https://cdn.example/touch.png?a=1&b=2", 180],
    ["<link rel='apple-touch-icon-precomposed' href=/touch.png>", "https://brand-three-1.org/touch.png", 152],
    ["", "https://brand-three-2.org/apple-touch-icon.png", 120],
  ].entries()) {
    const site = `https://brand-three-${i}.org/`, { asked, fetcher } = web({ [file]: ["image/png", png(40, side)], [google]: ["image/png", png(33, 32)], [site]: page(links) })
    const answer = await iconResponse({ id: "x", address: `a@brand-three-${i}.org` }, "image/png", fetcher)
    assert.equal(new DataView(await answer.arrayBuffer()).getUint32(16), side, file)
    assert.ok(asked.includes(file))
  }
  // The small one is better than none, and a website nobody knows is never visited.
  const only = web({ [google]: ["image/png", png(33, 32)] })
  assert.equal(new DataView(await (await iconResponse({ id: "x", address: "a@brand-four.org" }, "image/png", only.fetcher)).arrayBuffer()).getUint32(16), 32)
  const unknown = web({ "https://brand-five.org/": page('<link rel="apple-touch-icon" href="/touch.png">') })
  assert.equal((await iconResponse({ id: "x", address: "a@brand-five.org" }, all, unknown.fetcher)).status, 404)
  assert.ok(!unknown.asked.some(url => url.startsWith("https://brand-five.org")))
})
