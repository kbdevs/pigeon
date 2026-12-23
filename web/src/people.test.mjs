import { expect, test } from "bun:test"
import { accountLabel, initials, isAddress, knownPeople, peopleIn, readRecipients, recipientText, remember, suggestedGroup } from "./people.ts"

test("typed recipients split into finished addresses and the one being typed", () => {
  for (const [text, done, typing] of [["", [], ""], ["lee", [], "lee"], ["a@b.co, c@d.co; lee ", ["a@b.co", "c@d.co"], "lee "], ["a@b.co,", ["a@b.co"], ""], ["a@b.co\nc@d.co\n", ["a@b.co", "c@d.co"], ""]])
    expect(readRecipients(text)).toEqual({ done, typing })
  expect(recipientText(["a@b.co"], "le")).toBe("a@b.co, le")
  expect(["a@b.co", "lee", "a b@c.co", "a@b", "<a@b.co>"].map(isAddress)).toEqual([true, false, false, false, false])
})

test("people come from mail, best match first, and nobody is asked to write to a robot", () => {
  const row = (sender, sender_address) => ({ facts: { sender, sender_address } })
  const rows = [row("Kim Lee", "kim@example.org"), row("Lee Park", "park@example.org"), row("Shop", "no-reply@lee.example"), row("Lee Park", "PARK@example.org"), row("Ash", "leeward@example.org")]
  expect(peopleIn(rows, "lee").map((person) => person.name)).toEqual(["Kim Lee", "Lee Park", "Ash"])
  expect(peopleIn(rows, "l")).toEqual([])
  remember({ name: "Dana Ortiz", address: "Dana@Example.org" })
  remember({ name: "no-reply@example.org", address: "no-reply@example.org" })
  expect(knownPeople("ort")).toEqual([{ name: "Dana Ortiz", address: "dana@example.org" }])
})

test("initials, groups and short account names match the iPhone app", () => {
  expect(["Avery Dang", "Miki (Michelle) Castro", "npm", "kim@example.org", "O’Neil", "", "Zoë Núñez"].map(initials)).toEqual(["AD", "MC", "N", "K", "O", "", "ZN"])
  expect(["a@gmail.com", "a@northstar.example", "a@my.lakeside.edu", "482913@district.org", "a@district.org", "a@x.k12.ca.us"].map(suggestedGroup)).toEqual(["Personal", "Work", "School", "School", "Work", "School"])
  expect(["a@gmail.com", "team@northstar.example", "a@my.lakeside.edu", "a@shop.example.co.uk"].map(accountLabel)).toEqual(["a", "team@northstar", "a@lakeside", "a@example"])
})
