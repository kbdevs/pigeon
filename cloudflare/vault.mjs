// The passkey PRF output (hashed on the device) opens the mailbox. A session
// can resume only with its random device cookie, not a digest from the database.
const encode = s => new TextEncoder().encode(s)
const decode = s => Uint8Array.fromBase64(s, { alphabet: "base64url" })
const b64 = b => b.toBase64({ alphabet: "base64url", omitPadding: true })
export const mailKey = proof => crypto.subtle.importKey("raw", decode(proof), "AES-GCM", false, ["encrypt", "decrypt"])

export async function seal(key, label, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const bytes = encode(JSON.stringify(value))
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encode(label) }, key, bytes)
  return b64(iv) + "." + b64(new Uint8Array(data))
}

export async function open(key, label, box) {
  const [iv, encrypted] = box.split(".")
  const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(iv), additionalData: encode(label) }, key, decode(encrypted))
  return JSON.parse(new TextDecoder().decode(data))
}

export async function sessionKey(token, secret, purpose) {
  const material = await crypto.subtle.importKey("raw", decode(token), "HKDF", false, ["deriveKey"])
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: decode(secret), info: encode("Pigeon v1 " + purpose) },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
}
