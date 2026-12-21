import type { Actions } from "../actions"
import { el } from "../dom"
import type { AppState } from "../types"

export function renderLogin(state: AppState, actions: Actions, mode: "login" | "enroll", retry?: () => void): HTMLElement {
  const button = el(
    "button",
    {
      class: "key-btn is-primary login-submit",
      type: "button",
      disabled: state.loginBusy,
      onClick: retry ?? (() => void (mode === "enroll" ? actions.enroll() : actions.login())),
    },
    retry ? "Try again" : state.loginBusy
      ? mode === "enroll" ? "Creating passkey…" : "Signing in…"
      : mode === "enroll" ? "Create your passkey" : "Sign in with passkey",
  )

  const card = el(
    "main",
    { class: "login-card" },
    el("img", { class: "login-icon", src: "/icon-192.png", alt: "", width: 60, height: 60 }),
    el("h1", { class: "login-title" }, "Pigeon"),
    el("p", { class: "login-sub", role: retry ? "alert" : undefined }, retry ? state.loginError : window.location.host),
    state.nativeCallback
      ? el("a", { class: "key-btn is-primary login-submit", href: state.nativeCallback }, "Open Pigeon")
      : button,
    !retry && state.loginError ? el("p", { class: "login-error", role: "alert" }, state.loginError) : null,
    state.loginNotice ? el("p", { class: "login-hint", role: "status" }, state.loginNotice) : null,
    mode === "enroll"
      ? el("p", { class: "login-hint" }, "Save your passkey in a password manager you can use on all your devices.")
      : null,
  )

  return el("div", { class: "shell is-centered" }, card)
}
