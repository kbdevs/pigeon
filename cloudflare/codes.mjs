import { tidy } from "./text.mjs"

// Finds the one-time code in a sign-in email, so a reader can copy it with one tap.
// These are plain rules, so no code ever leaves Pigeon. When in doubt, there is no code:
// a promotion filed as one is worse than a code without a button.
// In every rule a space also matches a line break. HTML gets a break at each element.
const re = String.raw
const rule = pattern => new RegExp(pattern.replaceAll(" ", "\\s"), "gis")

// 123456, 123 456, 1 2 3 4 5 6
const long = re`\d{6,8}|\d{3}[ -]\d{3}|\d{4}[ -]\d{4}|\d(?: \d){5,7}`
// 1234 and 12345, but not a year or the end of a hidden phone or card number
const short = re`\d(?: \d){3,4}|\d{5}|(?<![•…x*]{2} ?)(?!(?:19|20)\d\d)\d{4}`
// 7KJ2Q, k3x9m2pq, M4P-2TQ, but not SAVE20
const mixed = re`(?=[a-z-]*\d)(?=[\d-]*[a-z])(?![a-z]{4,}\d+\b)(?:[a-z\d]{3,5}-[a-z\d]{3,5}|[a-z\d]{5,8})`
// Part of a longer number, a price, a date, an address or an amount is not a code.
const token = kinds => re`(?<![\w$€£#@+/.,-]|\d\x20)(${kinds})(?![\w%/-]|[.,:]\d|\x20\d| ?(?:minutes?|mins?|hours?|hrs?|days?|years?|people|users|members|points|lines|words|times)\b)`
const any = token(`${long}|${short}|${mixed}`)

// Shops, airlines, doors and compilers have codes too.
const code = re`(?<!\b(?:zip|post(?:al)?|area|country|promo\w*|coupon|discount|voucher|offer|gift|referral|invit\w+|error|status|exit|source|dress|qr|bar|product|payer|booking|reservation|order|pick-?up|tracking|meeting|class|course|section|sort|door|gate|building|wi-?fi)[ -])\b(?:code|pin|passcode)\b`
const signIn = re`(?:sign(?:ing)?|log(?:ging)?)[- ]?in`
// A code that says what it is for: “verification code”, “one-time Example sign-in code”
const named = re`(?:\b(?:${signIn}|verification|authentication|security|one[- ]?time|single[- ]use|(?:two|2)[- ]?(?:factor|step)|2fa|mfa|recovery|temporary)(?: (?!(?:with|using|and|or|to|for|the|your|this|use|enter)\b)[\w'’-]+){0,3} ${code}|\b(?:otp|one[- ]time password|verification key)\b)`
// A bare “code” needs the rest of the message to say that it is for signing in.
const proof = rule([named, re`\bto (?:[\w'’]+ ){0,3}(?:${signIn}|verify|confirm)\b[^.!?]{0,60}${code}`,
  re`${code}[^.!?]{0,40}\b(?:to (?:[\w'’]+ ){0,3}(?:${signIn}|verify|confirm)|for ${signIn})\b`,
  re`\b${signIn} (?:attempt|request)|\btried to ${signIn}|\b(?:get|be) (?:signed|logged) in\b|\breset your (?:[\w'’]+ )?password`,
  re`\b(?:didn['’]t|did not) (?:request|ask|try|attempt)|\b(?:don['’]t|do not|never) share|\bwas(?:n['’]t| not) you\b`,
  re`\b(?:expires?|valid|works)\b[^.!?]{0,30}\b(?:minutes?|hours?|once)\b`].join("|"))
const selling = /\b(?:discount|promo\w*|coupon|voucher)\b|\d% off|\$\d+ off/i
const elsewhere = /\b(?:checkout|flight|airline|booking|reservation|pick[- ]?up|driver|courier|locker|meeting|reward)\b/i
// Most mail has none of these words. Checking first keeps a long list cheap.
const hint = /code|pin\b|otp\b|one[- ]time|verification|\bto (?:sign|log|verify|confirm)/i
const never = /\be?-?gift ?card|\begift\b|\bcard number\b|\bmeeting (?:id|passcode)\b|\bdial-?in\b|\bwebinar\b/i

const rulesFor = noun => [
  // “482913 is your sign-in code”
  re`${any} is (?:your|the)\b[^.!?]{0,60}?${noun}`,
  // “code: 482913”, “code is 2031”, “code below on the website: 482913”
  re`${noun}(?: \((?:otp|pin|code)\))?[^.!?]{0,90}?(?: is|:) ?[*“"(]*${token(`${long}|${short}|\\d{4}|${mixed}`)}`,
  // “code 482913”
  re`${noun} ?[*“"(–—-]*${any}`,
  // A few words later, alone on its line or at the start of a sentence
  re`${noun}.{0,120}?\n[*“"(]*${any}[*”").]*(?=\n|$)`,
  re`${noun}.{0,120}?[\n.!?)] ?(?<!\b(?:number|id|ref|reference|case|ticket|invoice|order|account) )${token(long)}`,
].map(rule)
const namedRules = rulesFor(named), bareRules = rulesFor(code), isNamed = rule(named)
// “482913 – Example sign-in verification”
const start = rule(re`^\W*${token(long)}(?: ?[-–—:|•·].{0,60}?(?:\bverification\b|\bauthentication\b|${code})| .{0,60}?${code})`)
// “Use 482913 to sign in”
const use = rule(re`\b(?:use|enter) ${token(long)} to (?:[\w'’]+ ){0,3}(?:${signIn}|verify|confirm)\b`)

const clean = text => String(text || "").slice(0, 8000)
  .replace(/(?:https?:\/\/|www\.|mailto:)\S+|[^\s<>@]{1,64}@[^\s<>@]+/gi, " ")
  .split("\n").map(tidy).filter(Boolean).join("\n").slice(0, 2500)

// Mail that arrived before codes were saved still has a subject and a preview.
export const codeOf = row => row.code ?? signInCode(row.subject, row.snippet, row.bulk)

export function signInCode(subject, text, bulk = false) {
  if (!hint.test(subject) && !hint.test(text)) return null
  const title = clean(subject), body = clean(text)
  if (never.test(title) || never.test(body)) return null
  const find = (part, rules, ok) => {
    for (const pattern of rules) for (const match of part.matchAll(pattern)) if (ok(match)) return match[1]
  }
  const around = ({ index, input, 0: { length } }, far) => input.slice(Math.max(0, index - far), index + length + far)
  const clear = match => !selling.test(around(match, 120))
  const bare = match => ![title, body].some(part => selling.test(part) || elsewhere.test(part)) &&
    [title, match.input === title ? body.slice(0, 500) : around(match, 250)].some(part => part.search(proof) >= 0)
  const found = find(title, namedRules, clear) ?? find(body, namedRules, clear) ??
    // Mass mail has to name its code, here or in the subject. Promotions talk about codes and signing in too.
    (bulk && title.search(isNamed) < 0 ? undefined : find(title, [start, use], clear) ?? find(body, [use], clear) ?? find(title, bareRules, bare) ?? find(body, bareRules, bare))
  if (!found) return null
  const plain = found.replace(/[\s-]/g, "")
  return /^\d+$/.test(plain) ? plain : found
}
