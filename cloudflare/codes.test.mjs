import test from "node:test"
import assert from "node:assert/strict"
import { codeOf, signInCode } from "./codes.mjs"

test("finds the code in the shapes that sign-in mail uses", () => {
  for (const [subject, text, code] of [
    ["Example Access login code for admin.example.com", "Your Example Access code\n\n482913\n\nThis code expires after 10 minutes or if you request a new code.", "482913"],
    ["Verify your account", "To verify this email address belongs to you, enter the code below on the email verification page:\n904417", "904417"],
    ["Please verify your device", "enter the verification code on the unrecognized device.\n\nDevice: Chrome on macOS 14\nVerification code: 218904", "218904"],
    ["774201 is your Example code", "Someone tried to log in to your account.", "774201"],
    ["602 118 - Example Sign-in Verification", "We have received a login attempt.", "602118"],
    ["Your one-time code", "Your one-time code is 30719264. Don't share it.", "30719264"],
    ["Sign in", "Use 339208 to sign in to Example. If this wasn't you, ignore this email.", "339208"],
    ["Example login code", "Login code\n4\n0\n2\n7\n7\n1\nThis code will expire in 10 minutes.", "402771"],
    ["Example confirmation code: M4P-2TQ", "Enter it in your open browser window and we'll help you get signed in.", "M4P-2TQ"],
    ["Access from a new device", "Here is the Guard code you need to login to account alexdoe:\n\n7KJ2Q\n\nThis email was generated because of a login attempt.", "7KJ2Q"],
    ["Confirm your email", "Please enter this verification code to get started:\nk3x9m2pq", "k3x9m2pq"],
    ["Your sign-in code", "Enter this code to sign in\n\n6103\n\nThis code will expire in 15 minutes.", "6103"],
    ["Finish signing in", "Enter the code below to sign in. The code will expire in 10 minutes.\n\n860021\n\n55 Alder Blvd, San Jose, CA 95113", "860021"],
    ["Verify your email", "Verification code:&nbsp;\n**829\u200b104**", "829104"],
  ]) assert.equal(signInCode(subject, text), code, subject)
})

test("leaves every other number and code alone", () => {
  for (const [subject, text] of [
    ["Your exclusive code inside", "Use code 482913 at checkout for 20% off. Sign in to your account to redeem."],
    ["A little something for you", "Your code: SAVE20. Sign in to use it before Sunday."],
    ["Alex, your gift card is here", "Gift card number 6035 7100 2291 4482. Security code: 4821."],
    ["Your order #4829113 has shipped", "Sign in to track your order. ZIP code 94103. Pickup code: 482913"],
    ["Flight confirmation", "Confirmation code: H7KL9Q. Log in to manage your booking."],
    ["Security alert", "A new sign-in on Mac. December 21, 2026 10:41 AM"],
    ["Your password was changed", "If you did not do this, call 1-800-555-0143 and mention case 48291133."],
    ["We sent you a text", "We sent a verification code to the phone ending in 4821. Enter it to sign in."],
    ["Check your phone", "A sign-in code was sent to •••• 4821. It expires in 1440 minutes."],
    ["Sign in to Example", "If you did not request this code, ignore this email. Example, 548 Alder St, PMB 42061, San Francisco, CA 94104"],
    ["Invitation: Roadmap review", "Join Zoom Meeting. Meeting ID: 812 3456 7890 Passcode: 482913. Sign in to join."],
    ["[example/app] Fix login code handling (PR #4821)", "The login code in v1024 was refactored: 1200 lines removed, see issue #482913."],
    ["The week in AI", "Hackers sent login codes to 250000 people in 2026."],
    ["New login code 2026 edition", "Our guide is out."],
    // A bare “code” is not enough, even when signing in comes up.
    ["Your code is waiting", "Your code is 4821. Log in to claim your reward before Sunday."],
    ["Your pickup details", "Your code to pick up your order is 4821. Sign in to view the order."],
    ["Weekly team sync", "Join the meeting with passcode 482913. Sign in to join from your browser."],
    ["10000 - log in to see your points", "They expire soon."],
    [undefined, undefined],
  ]) assert.equal(signInCode(subject, text), null, subject)
})

test("mass mail has to name its code", () => {
  assert.equal(signInCode("Your code", "Your code is 4821. It expires in 24 hours.", true), null)
  assert.equal(signInCode("482017 is your Example verification code", "", true), "482017")
  assert.equal(signInCode("Example Access login code", "Your Example Access code\n482913\nThis code expires after 10 minutes.", true), "482913")
})

test("a hostile message cannot hold up the mailbox", () => {
  const from = performance.now()
  for (const text of ["sign in code is ", "verification ", "1 ", "a", "a@", "- "]) signInCode("Your login code", text.repeat(8000))
  assert.ok(performance.now() - from < 1000)
})

test("a saved code wins, and older mail falls back to its preview", () => {
  assert.equal(codeOf({ code: "482913", subject: "Your login code", snippet: "" }), "482913")
  assert.equal(codeOf({ subject: "Your login code", snippet: "Your login code is 218904. It expires" }), "218904")
  assert.equal(codeOf({ subject: "Lunch", snippet: "at 1230?" }), null)
})
