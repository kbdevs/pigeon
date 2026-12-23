import { dropFiles, readFile } from "./files.mjs"
import { saveSent } from "./imap.mjs"
import { sentCopy } from "./smtp.mjs"

// These keep a copy of everything that goes out through them. iCloud and the others leave that to the mail app.
export const keepsCopies = new Set(["gmail", "outlook"])

/** What the copy needs, under the ID of its draft. The files stay where they are until it is saved. */
export function waitingCopy({ files, trackingURL, quote, ...draft }) {
  // A provider that does keep copies has a few seconds to do it first.
  return { id: draft.id, draft, attempts: 0, after: Date.now() + 8000 }
}

/** Puts sent messages into the Sent folder of their account. The message itself has already arrived, so this tries until it works, and never looks like a failed send. */
export async function fileSent(mail, valid) {
  if (mail.busy.has("sent") || !valid()) return
  mail.busy.add("sent")
  try {
    for (const item of await mail.all("sent")) {
      const a = await mail.get("account", item.draft.account)
      // After its account was removed, the copy waits in case it comes back.
      if (!a || item.after > Date.now() || !valid()) continue
      const started = Date.now()
      let issue = null, added = false
      try {
        const files = item.draft.attachments.map(file => ({ ...file, read: () => readFile(mail, item.id, file) }))
        added = await saveSent(mail.imapAccount(a), await sentCopy({ ...item.draft, files }))
        mail.storage.transactionSync(() => {
          mail.remove("sent", item.id)
          dropFiles(mail, item.id)
        })
      } catch (err) {
        issue = err?.reason ?? "pigeon " + err?.name
        const attempts = item.attempts + 1
        mail.put("sent", item.id, await mail.pack("sent", item.id, { ...item, attempts, after: Date.now() + Math.min(3600000, 30000 * 2 ** attempts) }))
      }
      // Whether the provider had a copy already, to find out which ones keep them
      mail.progress("sent " + a.provider, { state: issue ? "failed" : added ? "saved" : "there", total: 1, done: issue ? 0 : 1, failed: issue ? 1 : 0, unavailable: Date.now() - started, issue })
    }
  } finally { mail.busy.delete("sent") }
}
