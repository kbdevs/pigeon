import type { Actions } from "../actions"
import { el, keycaps } from "../dom"
import { isAccountGoogle, isAccountPigeon } from "../format"
import { icon } from "../icons"
import { UI_SKINS } from "../skins"
import {
  DENSITIES,
  TEXT_SIZES,
  isDefaultPrefs,
} from "../theme"
import type { AppState } from "../types"
import { renderTracking } from "./tracking"

const emptyForm = { provider: "", address: "", password: "", alias: "", error: "", busy: false, providerPicked: false }

const accountFormState = { ...emptyForm }
export function clearAccountForm(): void {
  Object.assign(accountFormState, emptyForm)
}

function segmented<T extends string | number>(
  options: Array<{ id: T; name: string }>,
  current: T,
  label: string,
  onPick: (id: T) => void,
): HTMLElement {
  return el(
    "div",
    { class: "seg-well", role: "radiogroup", "aria-label": label },
    ...options.map((opt) =>
      el(
        "button",
        {
          class: `seg-btn${opt.id === current ? " is-active" : ""}`,
          type: "button",
          role: "radio",
          "aria-checked": opt.id === current ? "true" : "false",
          onClick: () => onPick(opt.id),
        },
        opt.name,
      ),
    ),
  )
}

export function renderSettings(state: AppState, actions: Actions): HTMLElement {
  if (state.settingsOpen === "tracking") return settingsSheet("Tracked mail", renderTracking(state, actions), actions)
  const p = state.prefs

  const accounts = state.dir?.accounts ?? []
  const accountsSection = el("div", null)
  const providers = [
    ["gmail", "Google"],
    ["icloud", "iCloud"],
    ["yahoo", "Yahoo"],
    ["fastmail", "Fastmail"],
    ["aol", "AOL"],
    ["zoho", "Zoho"],
  ] as const
  const provider = el(
    "select",
    { class: "account-form-control", name: "provider", required: true, "aria-label": "Email provider" },
    el("option", { value: "" }, "Choose a provider"),
    ...providers.map(([id, name]) => el("option", { value: id }, name)),
  )
  const address = el("input", {
    class: "account-form-control",
    name: "address",
    type: "email",
    autocomplete: "email",
    inputmode: "email",
    placeholder: "name@example.com",
    required: true,
    "aria-label": "Email address",
  })
  const password = el("input", {
    class: "account-form-control",
    name: "password",
    type: "password",
    autocomplete: "new-password",
    required: true,
    "aria-label": "App password",
  })
  const alias = el("input", {
    class: "account-form-control",
    name: "alias",
    type: "email",
    autocomplete: "email",
    inputmode: "email",
    placeholder: "alias@icloud.com",
    "aria-label": "iCloud custom address",
  })
  const aliasField = el("label", { class: "account-form-field", hidden: true }, el("span", null, "Custom address (optional)"), alias)
  const error = el("p", { class: "account-form-error", role: "alert", hidden: true })
  const submit = el("button", { class: "key-btn is-primary", type: "submit" }, "Add account")
  const providerForAddress = (value: string): string | null => {
    const domain = value.trim().toLowerCase().split("@").pop() ?? ""
    if (["gmail.com", "googlemail.com"].includes(domain)) return "gmail"
    if (["icloud.com", "me.com", "mac.com"].includes(domain)) return "icloud"
    if (["yahoo.com", "ymail.com", "rocketmail.com"].includes(domain) || /^yahoo\.[a-z.]+$/.test(domain)) return "yahoo"
    if (domain === "fastmail.com" || domain.endsWith(".fastmail.com")) return "fastmail"
    if (["aol.com", "aim.com"].includes(domain)) return "aol"
    if (domain === "zoho.com" || /^zoho\.[a-z.]+$/.test(domain)) return "zoho"
    return null
  }
  const providerHelp: Record<string, { label: string; href: string }> = {
    gmail: { label: "Create a Google app password", href: "https://myaccount.google.com/apppasswords" },
    icloud: { label: "Create an Apple app-specific password", href: "https://account.apple.com/account/manage" },
    yahoo: { label: "Create a Yahoo app password", href: "https://help.yahoo.com/kb/SLN15241.html" },
    fastmail: { label: "Create a Fastmail app password", href: "https://www.fastmail.help/hc/en-us/articles/360058752854-App-passwords" },
    aol: { label: "Create an AOL app password", href: "https://help.aol.com/articles/Create-and-manage-app-password" },
    zoho: { label: "Create a Zoho app password", href: "https://help.zoho.com/portal/en/kb/accounts/manage-your-zoho-account/security/articles/app-passwords" },
  }
  const help = el("a", { class: "account-form-note", target: "_blank", rel: "noopener noreferrer", hidden: true })
  const updateProviderHelp = () => {
    const item = providerHelp[provider.value]
    help.hidden = !item
    help.textContent = item?.label ?? ""
    if (item) help.href = item.href
    else help.removeAttribute("href")
  }
  provider.value = accountFormState.provider
  address.value = accountFormState.address
  password.value = accountFormState.password
  alias.value = accountFormState.alias
  aliasField.hidden = provider.value !== "icloud"
  updateProviderHelp()
  provider.addEventListener("change", () => {
    accountFormState.providerPicked = true
    accountFormState.provider = provider.value
    if (provider.value !== "icloud") {
      accountFormState.alias = ""
      alias.value = ""
    }
    aliasField.hidden = provider.value !== "icloud"
    updateProviderHelp()
  })
  address.addEventListener("input", () => {
    accountFormState.address = address.value
    const known = providerForAddress(address.value)
    if (known) {
      provider.value = known
      accountFormState.provider = known
      accountFormState.providerPicked = false
      if (known !== "icloud") {
        accountFormState.alias = ""
        alias.value = ""
      }
      aliasField.hidden = known !== "icloud"
      updateProviderHelp()
    } else if (!accountFormState.providerPicked) {
      provider.value = ""
      accountFormState.provider = ""
      accountFormState.alias = ""
      alias.value = ""
      aliasField.hidden = true
      updateProviderHelp()
    }
  })
  password.addEventListener("input", () => { accountFormState.password = password.value })
  alias.addEventListener("input", () => { accountFormState.alias = alias.value })
  error.textContent = accountFormState.error
  error.hidden = !accountFormState.error
  submit.disabled = accountFormState.busy
  submit.textContent = accountFormState.busy ? "Adding account…" : "Add account"
  const accountForm = el(
    "form",
    {
      class: "account-form",
      id: "account-form",
      onSubmit: async (ev: SubmitEvent) => {
        ev.preventDefault()
        if (accountFormState.busy || !accountForm.reportValidity()) return
        accountFormState.provider = provider.value
        accountFormState.address = address.value.trim()
        accountFormState.password = password.value
        accountFormState.alias = alias.value.trim()
        accountFormState.busy = true
        accountFormState.error = ""
        submit.disabled = true
        submit.textContent = "Adding account…"
        error.hidden = true
        try {
          await actions.addAccount(provider.value as "gmail" | "icloud" | "yahoo" | "fastmail" | "aol" | "zoho", address.value.trim(), password.value, provider.value === "icloud" ? alias.value.trim() || undefined : undefined)
          clearAccountForm()
          actions.closeSettings()
        } catch (err) {
          if (!(err instanceof Error && err.name === "AuthError")) {
            accountFormState.error = err instanceof Error ? err.message : "Pigeon couldn’t add this account. Check the details and try again."
            error.textContent = accountFormState.error
            error.hidden = false
          }
        } finally {
          accountFormState.busy = false
          submit.disabled = false
          submit.textContent = "Add account"
        }
      },
    },
    el("label", { class: "account-form-field" }, el("span", null, "Provider"), provider),
    el("label", { class: "account-form-field" }, el("span", null, "Email"), address),
    el("label", { class: "account-form-field" }, el("span", null, "App password"), password),
    aliasField,
    el("p", { class: "account-form-note" }, "For Google Workspace, choose Google. Pigeon uses your passkey to encrypt your app password on Cloudflare."),
    help,
    error,
    submit,
  )
  accountsSection.appendChild(el("div", { class: "settings-divider" }))
  accountsSection.appendChild(el("div", { class: "settings-section" }, "Add account"))
  accountsSection.appendChild(accountForm)
  if (state.info?.outlook === true) {
    const outlook = el("button", {
      class: "key-btn",
      type: "button",
      onClick: async (ev: MouseEvent) => {
        const button = ev.currentTarget as HTMLButtonElement
        button.disabled = true
        button.textContent = "Connecting…"
        try {
          await actions.connectOutlook()
        } finally {
          button.disabled = false
          button.textContent = "Connect Outlook"
        }
      },
    }, "Connect Outlook")
    accountsSection.appendChild(outlook)
  }
  if (accounts.length > 0) {
    accountsSection.appendChild(el("div", { class: "settings-divider" }))
    accountsSection.appendChild(el("div", { class: "settings-section" }, "Connected accounts"))
    for (const acct of accounts) {
      const nonGoogle = !isAccountGoogle(acct.info.kind) && !isAccountPigeon(acct.info.kind)
      const aliasesSupported = !isAccountPigeon(acct.info.kind)
      const canChooseDefault = acct.identities.filter((i) => i.verified).length > 1 || (aliasesSupported && acct.sender_aliases.length > 0)
      const aliasCount = aliasesSupported ? acct.sender_aliases.length : 0
      accountsSection.appendChild(
        el(
          "div",
          { class: "account-card" },
          el(
            "div",
            { class: "account-info" },
            el("div", { class: "account-name" }, acct.info.name || acct.info.address),
            acct.info.name === acct.info.address
              ? (acct.trouble ? el("div", { class: "account-addr" }, acct.trouble) : null)
              : el(
                  "div",
                  { class: "account-addr" },
                  acct.info.address + (acct.trouble ? ` · ${acct.trouble}` : ""),
                ),
          ),
          el(
            "div",
            { class: "account-actions" },
            canChooseDefault
              ? el(
                  "button",
                  {
                    class: "key-btn is-sm",
                    type: "button",
                    onClick: () => {
                      actions.closeSettings()
                      actions.openPalette({ kind: "fromDefault", account: acct.info.id })
                    },
                  },
                  "Default sender",
                )
              : null,
            nonGoogle
              ? el(
                  "button",
                  {
                    class: "key-btn is-sm",
                    type: "button",
                    onClick: () => {
                      actions.closeSettings()
                      actions.openPalette({ kind: "aliases", account: acct.info.id })
                    },
                  },
                  aliasCount > 0 ? `Sender aliases (${aliasCount})` : "Sender aliases",
                )
              : null,
          ),
        ),
      )
    }
  }

  const body = el(
    "div",
    { class: "settings-body" },
    el("div", { class: "settings-section" }, "Appearance"),
    el(
      "div",
      { class: "settings-row" },
      el("div", { class: "settings-row-label" }, "Density"),
      segmented(
        DENSITIES.map((d) => ({ id: d.id, name: d.name })),
        p.density,
        "Density",
        (d) => actions.setDensity(d),
      ),
    ),
    el(
      "div",
      { class: "settings-row" },
      el("div", { class: "settings-row-label" }, "Text size"),
      segmented(
        TEXT_SIZES.map((s) => ({ id: s, name: `${s}%` })),
        p.textSize,
        "Text size",
        (s) => actions.setTextSize(s),
      ),
    ),
    !isDefaultPrefs(p)
      ? el(
          "div",
          { class: "settings-reset" },
          el(
            "button",
            { class: "key-btn is-sm", type: "button", onClick: () => actions.resetPrefs() },
            "Reset appearance",
          ),
        )
      : null,
    el("div", { class: "settings-divider" }),
    el("div", { class: "settings-section" }, "View"),
    el(
      "div",
      { class: "settings-row" },
      el("div", { class: "settings-row-label" }, "Layout"),
      segmented(
        UI_SKINS.map((s) => ({ id: s.id, name: s.name })),
        p.layout,
        "Layout",
        (layout) => actions.setLayout(layout),
      ),
    ),
    el("div", { class: "settings-divider" }),
    el(
      "div",
      { class: "settings-row" },
      el("div", { class: "settings-row-label" }, "Image tracking"),
      el("button", { class: "key-btn is-sm", type: "button", onClick: () => actions.openSettings("tracking") }, "Tracked mail"),
    ),
    accountsSection,
    el("div", { class: "settings-divider" }),
    el(
      "div",
      { class: "settings-footer" },
      el("span", { class: "settings-version" }, `Pigeon ${state.info?.version ?? "0.2.2"}`),
      el(
        "button",
        {
          class: "key-btn is-sm is-danger",
          type: "button",
          onClick: () => {
            actions.closeSettings()
            void actions.logout()
          },
        },
        icon("logOut", 14),
        el("span", null, "Sign out"),
      ),
    ),
  )

  return settingsSheet("Settings", body, actions)
}

function settingsSheet(title: string, body: HTMLElement, actions: Actions): HTMLElement {
  const sheet = el(
    "div",
    { class: "settings-sheet", role: "dialog", "aria-modal": "true", "aria-label": title },
    el(
      "div",
      { class: "settings-head" },
      el("h2", { class: "settings-title" }, title),
      el(
        "button",
        { type: "button", title: "Close", "aria-label": "Close", onClick: () => actions.closeSettings() },
        keycaps(["Esc"]),
      ),
    ),
    body,
  )

  const scrim = el(
    "div",
    {
      class: "scrim is-center",
      onMouseDown: (ev: MouseEvent) => {
        if (ev.target === scrim) actions.closeSettings()
      },
    },
    sheet,
  )

  return scrim
}
