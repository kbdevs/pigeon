import { error, noStore, randomToken, validToken } from "./passkeys.mjs"
import { open, seal, sessionKey } from "./vault.mjs"

const authority = "https://login.microsoftonline.com/common/oauth2/v2.0"
const graph = "https://graph.microsoft.com/v1.0"
const scopes = "offline_access User.Read Mail.ReadWrite Mail.Send"
const timeout = () => AbortSignal.timeout(10000)
const json = (body, status = 200) => Response.json(body, { status, headers: noStore })
const configured = env => typeof env.MICROSOFT_CLIENT_ID === "string" && !!env.MICROSOFT_CLIENT_ID &&
  typeof env.MICROSOFT_CLIENT_SECRET === "string" && !!env.MICROSOFT_CLIENT_SECRET

function redirectURI(env) { return `https://${env.RP_ID}/` }

async function tokenRequest(env, form) {
  const response = await fetch(`${authority}/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.MICROSOFT_CLIENT_ID, client_secret: env.MICROSOFT_CLIENT_SECRET,
      redirect_uri: redirectURI(env), ...form }), signal: timeout(), redirect: "error",
  })
  if (!response.ok) {
    // Microsoft ends a sign-in after a new password, and after 90 days without use.
    const { error: code } = await response.json().catch(() => ({}))
    throw Object.assign(new Error("Outlook request failed"), { reason: ["invalid_grant", "interaction_required"].includes(code) ? "outlook" : "refused " + response.status })
  }
  const data = await response.json()
  if (typeof data.access_token !== "string" || !data.access_token || typeof data.refresh_token !== "string" ||
      !data.refresh_token || !Number.isFinite(Number(data.expires_in)) || Number(data.expires_in) <= 0)
    throw new Error("Outlook request failed")
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expires: Date.now() + Number(data.expires_in) * 1000 }
}

export async function refreshOutlook(env, refreshToken) {
  if (!configured(env) || typeof refreshToken !== "string" || !refreshToken || refreshToken.length > 16384)
    throw new Error("Outlook request failed")
  try { return await tokenRequest(env, { grant_type: "refresh_token", refresh_token: refreshToken, scope: scopes }) }
  catch (err) { throw Object.assign(new Error("Outlook request failed"), { reason: err?.reason ?? "connection" }) }
}

export async function startOutlook({ env, passkeys, id, token }) {
  if (!configured(env)) return error(503, "Outlook is not enabled")
  const state = randomToken()
  const verifier = randomToken()
  const challenge = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toBase64({
    alphabet: "base64url", omitPadding: true,
  })
  const key = await sessionKey(token, env.MAIL_KEY, "session")
  const binding = JSON.stringify({ id, verifier: await seal(key, id, verifier) })
  await passkeys.issue("outlook", state, 600, binding)
  const url = new URL(`${authority}/authorize`)
  url.search = new URLSearchParams({ client_id: env.MICROSOFT_CLIENT_ID, response_type: "code",
    redirect_uri: redirectURI(env), response_mode: "fragment", prompt: "select_account", scope: scopes, state,
    code_challenge: challenge, code_challenge_method: "S256" }).toString()
  return json({ url: url.toString() })
}

export async function finishOutlook({ env, passkeys, id, token, code, state, mail, valid }) {
  if (!configured(env)) return error(503, "Outlook is not enabled")
  if (typeof code !== "string" || !code || code.length > 4096 || /[\x00-\x20\x7f]/u.test(code) || !validToken(state))
    return error(400, "Invalid request")
  const pending = await passkeys.consume("outlook", state)
  if (!pending) return error(400, "Outlook authorization expired. Start again.")
  let binding
  try { binding = JSON.parse(pending.binding) } catch { return error(400, "Outlook authorization expired. Start again.") }
  if (typeof valid !== "function" || !await valid()) return error(401, "Sign in again to connect Outlook.")
  if (binding.id !== id) return error(409, "Start the Outlook connection again in this browser.")
  try {
    const key = await sessionKey(token, env.MAIL_KEY, "session")
    const verifier = await open(key, id, binding.verifier)
    if (!validToken(verifier)) throw new Error("Outlook request failed")
    const tokens = await tokenRequest(env, { grant_type: "authorization_code", code, code_verifier: verifier })
    const meResponse = await fetch(`${graph}/me?$select=id,mail,userPrincipalName`, {
      headers: { authorization: `Bearer ${tokens.accessToken}` }, signal: timeout(), redirect: "error",
    })
    if (!meResponse.ok) throw new Error("Outlook request failed")
    const me = await meResponse.json()
    const address = typeof me.mail === "string" && me.mail ? me.mail : me.userPrincipalName
    if (typeof me.id !== "string" || !me.id || typeof address !== "string" || address.length > 320 ||
        !/^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]+$/u.test(address))
      throw new Error("Outlook request failed")
    const mailbox = await fetch(`${graph}/me/mailFolders/inbox?$select=id`, {
      headers: { authorization: `Bearer ${tokens.accessToken}` }, signal: timeout(), redirect: "error",
    })
    if (!mailbox.ok || typeof (await mailbox.json()).id !== "string") throw new Error("Outlook request failed")
    if (!await valid()) return error(401, "Sign in again to connect Outlook.")
    const result = await mail.addOutlook({ msID: me.id, address }, tokens, valid)
    if (!(result instanceof Response) || !result.ok) return error(503, "Pigeon couldn’t save the Outlook account. Try again.")
    return json({ ok: true })
  } catch {
    return error(502, "Pigeon couldn’t connect to Outlook. Check the account and try again.")
  }
}
