import { open, seal, sessionKey } from "./vault.mjs"
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
} from "@simplewebauthn/server"
import { decodeClientDataJSON } from "@simplewebauthn/server/helpers"

const encoding = { alphabet: "base64url", omitPadding: true }
const encode = value => new TextEncoder().encode(value)
export const randomToken = () => crypto.getRandomValues(new Uint8Array(32)).toBase64(encoding)
export const digest = async value => new Uint8Array(await crypto.subtle.digest("SHA-256", encode(value))).toBase64(encoding)
export const validToken = value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value)
export const noStore = { "cache-control": "no-store", "x-content-type-options": "nosniff" }
const json = (body, status = 200) => Response.json(body, { status, headers: noStore })
export const error = (status, message) => json({ error: message }, status)
export const authPaths = new Set([
  "/auth/enroll-ticket", "/auth/register/options", "/auth/register/verify",
  "/auth/options", "/auth/verify", "/auth/exchange",
])

export class Passkeys {
  constructor(sql, env) {
    this.sql = sql
    this.rpID = env.RP_ID
    this.enrollmentKey = env.ENROLLMENT_KEY
    this.secret = env.MAIL_KEY
    sql.exec("CREATE TABLE IF NOT EXISTS owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT UNIQUE, public_key TEXT, counter INTEGER, handle TEXT)")
    sql.exec("CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL, binding TEXT)")
    sql.exec("CREATE INDEX IF NOT EXISTS pending_expiry ON pending(expires)")
  }

  // Private enrollment tickets and callback codes are stored only as digests.
  async issue(kind, value, seconds, binding = null) {
    const id = await digest(value)
    this.sql.exec("DELETE FROM pending WHERE expires <= ?", Date.now())
    this.sql.exec("INSERT INTO pending VALUES (?, ?, ?, ?)", id, kind, Date.now() + seconds * 1000, binding)
  }

  async consume(kind, value) {
    if (!validToken(value)) return null
    const id = await digest(value)
    return this.sql.exec("DELETE FROM pending WHERE id = ? AND kind = ? AND expires > ? RETURNING binding",
      id, kind, Date.now()).toArray()[0]
  }

  async authenticate(request, path, body, createSession) {
    const owner = this.sql.exec("SELECT * FROM owner").toArray()[0]
    const rpID = this.rpID
    const invalid = () => error(401, "Passkey verification failed. Try again.")
    if (path === "/auth/enroll-ticket" || path.startsWith("/auth/register/")) {
      if (owner) return error(409, "Pigeon already has a passkey. Sign in with it.")
      if (path === "/auth/enroll-ticket") {
        // Only the owner may initiate setup. This endpoint cannot issue a mail session.
        const supplied = request.headers.get("Authorization")?.match(/^Bearer ([\w-]{43})$/)?.[1]
        if (!validToken(supplied) || !validToken(this.enrollmentKey) ||
            !crypto.subtle.timingSafeEqual(encode(supplied), encode(this.enrollmentKey))) return error(403, "Use your private setup link.")
        const ticket = randomToken()
        this.sql.exec("DELETE FROM pending WHERE kind IN ('ticket', 'register')")
        await this.issue("ticket", ticket, 600)
        return json({ ticket })
      }
      if (path === "/auth/register/options") {
        if (!await this.consume("ticket", body.ticket)) return error(403, "Open a new setup link and try again.")
        const options = await generateRegistrationOptions({
          rpName: "Pigeon", rpID, userName: "Pigeon", userDisplayName: "Pigeon",
          timeout: 120000, attestationType: "none",
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
        })
        await this.issue("register", options.challenge, 120, options.user.id)
        return json(options)
      }
    }

    if (path === "/auth/options") {
      if (!owner) return error(409, "Open your private setup link to create the first passkey.")
      if (body.native !== undefined && !validToken(body.native)) return error(400, "Invalid app request.")
      const options = await generateAuthenticationOptions({ rpID, timeout: 120000, userVerification: "required" })
      await this.issue("login", options.challenge, 120, body.native)
      return json(options)
    }
    if (path === "/auth/exchange") {
      if (!validToken(body.verifier)) return invalid()
      const grant = await this.consume("code", body.code)
      if (!grant) return invalid()
      const key = await sessionKey(body.code, this.secret, "native")
      const proof = await open(key, await digest(body.verifier), grant.binding).catch(() => null)
      return proof ? createSession(proof) : invalid()
    }

    // Read only the challenge for the lookup. SimpleWebAuthn verifies the full response below.
    const { response } = body
    const registering = path === "/auth/register/verify"
    let checked
    try {
      const clientData = decodeClientDataJSON(response.response.clientDataJSON)
      if (clientData.crossOrigin) return invalid()
      const pending = await this.consume(registering ? "register" : "login", clientData.challenge)
      if (!pending) return invalid()
      const expected = {
        response, expectedChallenge: clientData.challenge, expectedRPID: rpID,
        expectedOrigin: "https://" + rpID, requireUserVerification: true,
      }
      if (registering) {
        const { verified, registrationInfo } = await verifyRegistrationResponse(expected)
        if (!verified || !registrationInfo) return invalid()
        const { id, publicKey, counter } = registrationInfo.credential
        this.sql.exec("INSERT OR IGNORE INTO owner VALUES (1, ?, ?, ?, ?)", id, publicKey.toBase64(encoding), counter, pending.binding)
        if (this.sql.exec("SELECT changes() AS n").one().n !== 1) return error(409, "A passkey is already registered.")
        return json({ ok: true })
      }
      if (!owner || response.id !== owner.id ||
          (response.response.userHandle && response.response.userHandle !== owner.handle)) return invalid()
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        ...expected,
        credential: {
          id: owner.id, publicKey: Uint8Array.fromBase64(owner.public_key, encoding), counter: owner.counter,
        },
      })
      if (!verified) return invalid()
      const counter = authenticationInfo.newCounter
      this.sql.exec("UPDATE owner SET counter = ? WHERE id = ? AND counter = ?", counter, owner.id, owner.counter)
      if (this.sql.exec("SELECT changes() AS n").one().n !== 1) return invalid()
      checked = pending
    } catch {
      return invalid()
    }
    if (!validToken(body.vault)) return error(403, "Sign in with a passkey that supports encrypted mail.")
    if (!checked.binding) return createSession(body.vault)
    // Native sign-in requires a fresh assertion. Only the originating app has the PKCE verifier.
    const code = randomToken()
    const key = await sessionKey(code, this.secret, "native")
    await this.issue("code", code, 60, await seal(key, checked.binding, body.vault))
    return json({ code })
  }
}
