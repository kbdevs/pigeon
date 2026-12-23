// Files on their way out. Each one is encrypted in parts, stored under the draft it belongs to, and gone when the draft is.
// A row of the database holds two megabytes at most, and a file grows by three quarters on its way into one.
export const partSize = 720 * 1024
export const maxFiles = 10 * 1024 * 1024
const partLength = partSize / 3 * 4
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

const kind = "upload"
const place = (draft, file, index) => `${draft}/${file}/${index}`

/** A name that is safe in a mail header and on every computer. */
export function fileName(value) {
  const name = String(value ?? "").normalize("NFC").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"\\/:*?<>|]+/gu, " ").replace(/\s+/g, " ").replace(/^[.\s]+|\s+$/g, "")
  if ([...name].length <= 100) return name || "Attachment"
  const dot = name.lastIndexOf("."), end = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : ""
  return [...name.slice(0, name.length - end.length)].slice(0, 100 - end.length).join("").trimEnd() + end
}

export const fileType = value => /^[\w!#$&^.+-]{1,60}\/[\w!#$&^.+-]{1,80}$/.test(value ?? "") ? value.toLowerCase() : "application/octet-stream"

/** Base64 as the page sends it: whole groups of four, padded only at the end. */
const isPart = data => typeof data === "string" && data.length > 0 && data.length <= partLength && data.length % 4 === 0 && /^[A-Za-z\d+/]+={0,2}$/.test(data)

const total = draft => (draft.attachments ?? []).reduce((sum, file) => sum + (file.size || 0), 0)

/** One part of a file. It counts for nothing until the whole file is attached. */
export async function storePart(mail, { draft, file, index, data } = {}) {
  if (!uuid.test(file ?? "") || !Number.isInteger(index) || index < 0 || index * partSize >= maxFiles || !isPart(data)) return "This file couldn’t be read. Try again."
  if (typeof draft !== "string" || !await mail.get("draft", draft)) return "This item changed. Refresh and try again."
  const box = await mail.pack(kind, place(draft, file, index), data)
  // The draft may have been sent or discarded in the meantime.
  if (!mail.sql.exec("SELECT 1 FROM vault WHERE kind='draft' AND id=?", draft).toArray().length) return "This item changed. Refresh and try again."
  const parts = mail.sql.exec("SELECT count(*) AS n FROM vault WHERE kind=? AND id>=? AND id<?", kind, draft + "/", draft + "0").one().n
  if (parts >= 2 * Math.ceil(maxFiles / partSize)) return "Files can add up to 10 MB in one message."
  mail.put(kind, place(draft, file, index), box)
  return null
}

/** Turns stored parts into an attachment. Returns what is wrong, if anything is. */
export function attachFile(mail, draft, { file, name, mime, size, parts } = {}) {
  if (!uuid.test(file ?? "") || !Number.isInteger(size) || size < 1 || parts !== Math.ceil(size / partSize)) return "This file couldn’t be read. Try again."
  if ((draft.attachments ?? []).some(other => other.id === file)) return null
  if (total(draft) + size > maxFiles) return "Files can add up to 10 MB in one message."
  const stored = mail.sql.exec("SELECT count(*) AS n FROM vault WHERE kind=? AND id>=? AND id<?", kind, place(draft.id, file, ""), `${draft.id}/${file}0`).one().n
  if (stored !== parts) return "This file didn’t arrive completely. Attach it again."
  draft.attachments = [...draft.attachments ?? [], { id: file, name: fileName(name), mime: fileType(mime), size, parts }]
  return null
}

/** Without a file, everything that belongs to the draft. */
export function dropFiles(mail, draft, file) {
  const start = file ? `${draft}/${file}` : draft
  mail.sql.exec("DELETE FROM vault WHERE kind=? AND id>=? AND id<?", kind, start + "/", start + "0")
}

/** The parts of one file as base64, one at a time. Every part but the last is a multiple of three bytes, so they join without a seam. */
export async function* readFile(mail, draft, { id, parts }) {
  for (let index = 0; index < parts; index++) {
    const data = await mail.get(kind, place(draft, id, index))
    if (!data) throw new Error("Missing file part")
    yield data
  }
}

/** The files of a message that is being forwarded. Returns the rows to store with the draft, and the names of files that are too large. */
export async function copyFiles(mail, draft, attachments) {
  const rows = [], left = []
  for (const source of attachments ?? []) {
    if (source.inline) continue
    const data = source.fileID && total(draft) + source.size <= maxFiles ? await mail.get("attachment", source.fileID) : null
    if (!data) { left.push(fileName(source.name)); continue }
    const id = crypto.randomUUID(), parts = Math.ceil(data.length / partLength)
    for (let index = 0; index < parts; index++)
      rows.push([kind, place(draft.id, id, index), await mail.pack(kind, place(draft.id, id, index), data.slice(index * partLength, (index + 1) * partLength))])
    draft.attachments.push({ id, name: fileName(source.name), mime: fileType(source.mime), size: source.size, parts })
  }
  return { rows, left }
}
