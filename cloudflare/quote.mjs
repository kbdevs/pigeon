// What a reply or a forward carries below its text, the way every mail program writes it.

function dateLine(date, zone) {
  const day = { month: "short", day: "numeric", year: "numeric" }
  try {
    if (zone) {
      const parts = new Intl.DateTimeFormat("en-US", { ...day, weekday: "short", timeZone: zone }).format(date)
      return parts + " at " + new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: zone }).format(date).replace(/\u202f/g, " ")
    }
  } catch { /* A time zone nobody knows. The day is enough. */ }
  return new Intl.DateTimeFormat("en-US", { ...day, timeZone: "UTC" }).format(date)
}

const person = ({ name, address }) => name && name.toLowerCase() !== address.toLowerCase() ? `${name.replace(/[<>"\r\n]+/g, " ").trim()} <${address}>` : address

/** Text that was made from a web page has empty lines between all of its parts. */
const calm = text => text.replace(/\r\n?/g, "\n").replace(/[ \t\u00a0]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 100000)

export function quoteOf({ from, to = [], cc = [], date, subject, text }, forward, zone) {
  const words = calm(text), when = dateLine(date, zone)
  if (!forward) return `On ${when}, ${person(from)} wrote:\n` + words.replace(/^/gm, "> ")
  return ["---------- Forwarded message ---------", "From: " + person(from), "Date: " + when, "Subject: " + subject, to.length && "To: " + to.map(person).join(", "),
    cc.length && "Cc: " + cc.map(person).join(", ")].filter(Boolean).join("\n") + "\n\n" + words
}
