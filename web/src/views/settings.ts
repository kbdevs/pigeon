import type { Actions } from "../actions"
import { historyRequest, type HistoryState } from "../api"
import { el, keycaps } from "../dom"
import { isAccountGoogle, isAccountPigeon } from "../format"
import { icon } from "../icons"
import { UI_SKINS } from "../skins"
import {
  DENSITIES,
  TEXT_SIZES,
  isDefaultPrefs,
} from "../theme"
import type { AccountEntry, AppState } from "../types"
import { renderTracking } from "./tracking"

const emptyForm = { provider: "", address: "", password: "", alias: "", error: "", busy: false, providerPicked: false }

const accountFormState = { ...emptyForm }

const emptyHistory: HistoryState = { state: "idle", id: "", since: "", total: 0, done: 0, failed: 0, estimatedUSD: 0, unavailable: 0 }
const historyForm = { since: dateDaysAgo(29), primaryOnly: false, result: { ...emptyHistory }, busy: false, error: "", timer: 0 }
let historyUpdate: (() => void) | null = null
let historyMounted = false
let historyRevision = 0

function dateDaysAgo(days: number): string {
  const date = new Date()
  date.setDate(date.getDate() - days)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

export function clearHistoryPolling(): void {
  historyRevision++
  window.clearTimeout(historyForm.timer)
  historyUpdate = null
  historyMounted = false
  Object.assign(historyForm, { timer: 0, busy: false, error: "", since: dateDaysAgo(29), primaryOnly: false, result: { ...emptyHistory } })
}

async function updateHistory(body: Parameters<typeof historyRequest>[0]): Promise<void> {
  const revision = ++historyRevision
  window.clearTimeout(historyForm.timer)
  historyForm.busy = body.action !== "status"
  historyForm.error = ""
  historyUpdate?.()
  try {
    const result = await historyRequest(body)
    if (revision !== historyRevision) return
    historyForm.result = result
    historyForm.primaryOnly = !!result.primaryOnly
    if (result.since) historyForm.since = result.since
  } catch (err) {
    if (revision !== historyRevision) return
    historyForm.error = err instanceof Error ? err.message : "Couldn’t update mail sorting."
  } finally {
    if (revision === historyRevision && historyMounted) {
      historyForm.busy = false
      historyUpdate?.()
      if (historyForm.result.state === "running") {
        historyForm.timer = window.setTimeout(() => { void updateHistory({ action: "status" }) }, 3000)
      }
    }
  }
}

function formatUsd(amount: number): string {
  return new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(amount)
}

function historyStatusContent(result: HistoryState): HTMLElement[] {
  if (result.state === "idle") return []
  const content: string[] = []
  if (result.state === "estimated") {
    content.push(`${result.total.toLocaleString()} ${result.primaryOnly ? "Primary" : "unsorted"} ${result.total === 1 ? "message" : "messages"} · ${formatUsd(result.estimatedUSD)} estimated`)
    if (result.unavailable > 0) content.push(result.unavailable === 1
      ? "Partial estimate. 1 inbox was skipped because its provider was unavailable."
      : `Partial estimate. ${result.unavailable} inboxes were skipped because their providers were unavailable.`)
  } else if (result.state === "running") {
    content.push(`Processed ${result.done.toLocaleString()} of ${result.total.toLocaleString()} · ${result.failed.toLocaleString()} failed`)
  } else {
    const count = result.done.toLocaleString()
    const progress = result.state === "completed"
      ? `Processed ${count} ${result.done === 1 ? "message" : "messages"}`
      : `Sorting stopped · ${count} of ${result.total.toLocaleString()} processed`
    content.push(`${progress} · ${result.failed.toLocaleString()} failed`)
  }
  return content.map((line) => el("p", { class: "history-status-line" }, line))
}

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

function inboxSwitch(acct: AccountEntry, actions: Actions): HTMLElement {
  const input = el("input", {
    type: "checkbox",
    role: "switch",
    id: `in-inbox-${acct.info.id}`,
    checked: acct.in_inbox !== false,
    "aria-label": `Show ${acct.info.address} in Inbox`,
    onChange: () => void actions.setInInbox(acct.info.id, input.checked),
  })
  return el("label", { class: "inbox-switch" }, "In Inbox", input)
}

export function renderSettings(state: AppState, actions: Actions): HTMLElement {
  if (state.settingsOpen === "tracking") {
    clearHistoryPolling()
    return settingsSheet("Tracked mail", renderTracking(state, actions), actions)
  }
  historyUpdate = null
  if (!historyMounted) {
    historyMounted = true
    void updateHistory({ action: "status" })
  }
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
    { class: "account-form-control", id: "account-provider", name: "provider", required: true, "aria-label": "Email provider" },
    el("option", { value: "" }, "Choose a provider"),
    ...providers.map(([id, name]) => el("option", { value: id }, name)),
  )
  const address = el("input", {
    class: "account-form-control",
    id: "account-address",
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
    id: "account-password",
    name: "password",
    type: "password",
    autocomplete: "new-password",
    required: true,
    "aria-label": "App password",
  })
  const alias = el("input", {
    class: "account-form-control",
    id: "account-alias",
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
  const resetEstimate = () => {
    historyRevision++
    historyForm.error = ""
    historyForm.result = { ...emptyHistory }
    historyUpdate?.()
  }
  const historyMode = el("select", {
    class: "account-form-control",
    id: "history-mode",
    onChange: (event: Event) => {
      historyForm.primaryOnly = (event.currentTarget as HTMLSelectElement).value === "primary"
      resetEstimate()
    },
  }, el("option", { value: "unsorted" }, "Unsorted mail"), el("option", { value: "primary" }, "Recheck Primary"))
  const historyNote = el("p", { class: "history-note" })
  const historyDate = el("input", {
    class: "account-form-control history-date",
    id: "history-date",
    type: "date",
    name: "since",
    max: dateDaysAgo(0),
    value: historyForm.since,
    "aria-label": "Sort mail from this date through today",
    onInput: (event: Event) => {
      historyForm.since = (event.currentTarget as HTMLInputElement).value
      resetEstimate()
    },
  })
  const historyStatus = el("div", { class: "history-status", role: "status", "aria-live": "polite" })
  const historyError = el("p", { class: "account-form-error", role: "alert", hidden: !historyForm.error }, historyForm.error)
  const estimateButton = el("button", {
    class: "key-btn is-sm", type: "button",
    onClick: () => void updateHistory({ action: historyForm.primaryOnly ? "estimate-primary" : "estimate", since: historyForm.since }),
  })
  const startButton = el("button", {
    class: "key-btn is-primary is-sm", type: "button",
    onClick: () => void updateHistory({ action: historyForm.result.primaryOnly ? "start-primary" : "start", id: historyForm.result.id }),
  })
  const stopButton = el("button", {
    class: "key-btn is-sm", type: "button",
    onClick: () => void updateHistory({ action: "cancel", id: historyForm.result.id }),
  }, "Stop sorting")
  const updateHistoryView = () => {
    historyMode.value = historyForm.primaryOnly ? "primary" : "unsorted"
    historyNote.textContent = historyForm.primaryOnly
      ? "Earlier versions put mail in Primary when sorting failed. This check can also include correctly sorted messages."
      : "Count unsorted messages across all connected inboxes. The estimate is free."
    if (historyDate.value !== historyForm.since) historyDate.value = historyForm.since
    historyStatus.replaceChildren(...historyStatusContent(historyForm.result))
    historyError.textContent = historyForm.error
    historyError.hidden = !historyForm.error
    startButton.hidden = historyForm.result.state !== "estimated" || !historyForm.result.total
    startButton.textContent = `${historyForm.primaryOnly ? "Recheck" : "Sort"} ${historyForm.result.total.toLocaleString()} ${historyForm.result.total === 1 ? "message" : "messages"}`
    startButton.disabled = historyForm.busy || historyForm.result.total === 0
    stopButton.hidden = historyForm.result.state !== "running"
    estimateButton.hidden = historyForm.result.state === "running"
    estimateButton.disabled = historyForm.busy || !historyForm.since || !historyDate.validity.valid
    estimateButton.textContent = historyForm.busy ? "Working…" : "Estimate cost"
    historyDate.disabled = historyForm.busy || historyForm.result.state === "running"
    historyMode.disabled = historyDate.disabled
    stopButton.disabled = historyForm.busy
  }
  historyUpdate = updateHistoryView
  updateHistoryView()
  accountsSection.appendChild(el("div", { class: "settings-section" }, "Sort earlier mail"))
  accountsSection.appendChild(el("label", { class: "account-form-field history-field" }, el("span", null, "Messages"), historyMode))
  accountsSection.appendChild(historyNote)
  accountsSection.appendChild(el("label", { class: "account-form-field history-field" }, el("span", null, "From this date through today"), historyDate))
  accountsSection.appendChild(el("p", { class: "history-note" }, "Sorting sends the sender’s domain, filtered subject and a short preview to OpenRouter with zero data retention. Cost depends on message length."))
  accountsSection.appendChild(el("div", { class: "history-actions" }, estimateButton, startButton, stopButton))
  accountsSection.appendChild(historyStatus)
  accountsSection.appendChild(historyError)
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
    if (accounts.length > 1) {
      accountsSection.appendChild(el("p", { class: "history-note" },
        "Turn an account off to keep its mail out of Inbox. You’ll still find it in its own inbox and in search."))
    }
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
            accounts.length > 1 ? inboxSwitch(acct, actions) : null,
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
