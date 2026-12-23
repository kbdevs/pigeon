import type { AccountProvider, Actions } from "../actions"
import { historyRequest, type HistoryState } from "../api"
import { phone } from "../compose"
import { el, kept, patch } from "../dom"
import { icon, type IconName } from "../icons"
import { groupOf } from "../people"
import { DENSITIES, TEXT_SIZES } from "../theme"
import type { AccountEntry, AppState, SettingsPage, SortingRules } from "../types"
import { accountMenu, groupMenu, renewLabel } from "./folders"
import { openMenu } from "./menu"
import { LAYOUTS } from "./shell"
import { renderTracking } from "./tracking"

const PAGES: Array<{ id: SettingsPage; name: string; symbol: IconName }> = [
  { id: "general", name: "General", symbol: "sliders" },
  { id: "accounts", name: "Accounts", symbol: "people" },
  { id: "sorting", name: "Sorting", symbol: "tag" },
  { id: "tracked", name: "Tracked", symbol: "eye" },
]

// What the open page needs to know. It lives as long as Settings is open.
const emptyForm = { open: false, provider: "" as AccountProvider | "", picked: false, address: "", password: "", alias: "", error: "", busy: false }
const form = { ...emptyForm }
const emptyRenewal = { account: "", password: "", error: "", busy: false }
const renewal = { ...emptyRenewal }
/** What is typed into the name field, until it is saved */
const owner: { name: string | null; busy: boolean } = { name: null, busy: false }
const idle: HistoryState = { state: "idle", id: "", since: "", total: 0, done: 0, failed: 0, estimatedUSD: 0, unavailable: 0 }
const earlier = { since: "", result: idle, busy: false, error: "", timer: 0, run: 0 }
const sorting: { rules: SortingRules | null; busy: boolean; error: string; timer: number; run: number } = { rules: null, busy: false, error: "", timer: 0, run: 0 }
let repaint: (() => void) | null = null

export function openAccountForm(): void { form.open = true }
export function openRenewForm(account: string): void {
  Object.assign(renewal, emptyRenewal, { account })
  repaint?.()
}

export function clearSettings(): void {
  window.clearTimeout(earlier.timer)
  window.clearTimeout(sorting.timer)
  Object.assign(form, emptyForm)
  Object.assign(renewal, emptyRenewal)
  Object.assign(owner, { name: null, busy: false })
  Object.assign(earlier, { since: "", result: idle, busy: false, error: "", timer: 0, run: earlier.run + 1 })
  Object.assign(sorting, { rules: null, busy: false, error: "", timer: 0, run: sorting.run + 1 })
  repaint = null
}

const block = (title: string, note: string | null, ...rows: Array<Node | null>) => el("section", { class: "set-block" }, title ? el("h3", { class: "set-title" }, title) : null,
  el("div", { class: "set-rows" }, ...rows), note ? el("p", { class: "set-note" }, note) : null)
const line = (label: string, control: Node, detail = "") => el("div", { class: "set-row" }, el("div", { class: "set-label" }, label, detail ? el("span", null, detail) : null), control)

function choice<T extends string | number>(label: string, options: Array<{ id: T; name: string }>, current: T, pick: (id: T) => void): HTMLElement {
  return el("div", { class: "choice", role: "radiogroup", "aria-label": label }, ...options.map((option) => el("button", {
    type: "button", role: "radio", "aria-checked": String(option.id === current), class: `choice-btn${option.id === current ? " is-active" : ""}`, onClick: () => pick(option.id) }, option.name)))
}

function toggle(label: string, on: boolean, change: (on: boolean) => void, id: string): HTMLElement {
  return el("input", { class: "switch", type: "checkbox", role: "switch", id, checked: on, "aria-label": label, onChange: (ev: Event) => change((ev.currentTarget as HTMLInputElement).checked) })
}

// General

function general(state: AppState, actions: Actions): HTMLElement[] {
  const { prefs } = state
  return [
    block("Reading", "Senders can see when you open a message with images.", line("Load images", toggle("Load images", prefs.images, actions.setImages, "set-images"))),
    block("Layout", null,
      phone() ? null : line("Layout", choice("Layout", LAYOUTS, prefs.layout, actions.setLayout), LAYOUTS.find((layout) => layout.id === prefs.layout)?.summary),
      line("Density", choice("Density", DENSITIES, prefs.density, actions.setDensity)),
      line("Text size", choice("Text size", TEXT_SIZES.map((size) => ({ id: size, name: `${size}%` })), prefs.textSize, actions.setTextSize))),
    el("div", { class: "set-foot" }, el("button", { class: "pill", type: "button", onClick: () => { actions.closeSettings(); void actions.logout() } }, "Sign out"), el("span", null, `Pigeon ${state.info?.version ?? ""}`)),
  ]
}

// Accounts

const PROVIDERS: Array<{ id: AccountProvider; name: string; help: string; href: string; domains: RegExp }> = [
  { id: "gmail", name: "Google", help: "Create a Google app password", href: "https://myaccount.google.com/apppasswords", domains: /^(?:gmail|googlemail)\.com$/ },
  { id: "icloud", name: "iCloud", help: "Create an Apple app-specific password", href: "https://account.apple.com/account/manage", domains: /^(?:icloud|me|mac)\.com$/ },
  { id: "yahoo", name: "Yahoo", help: "Create a Yahoo app password", href: "https://help.yahoo.com/kb/SLN15241.html", domains: /^(?:ymail|rocketmail)\.com$|^yahoo\.[a-z.]+$/ },
  { id: "fastmail", name: "Fastmail", help: "Create a Fastmail app password", href: "https://www.fastmail.help/hc/en-us/articles/360058752854-App-passwords", domains: /(?:^|\.)fastmail\.com$/ },
  { id: "aol", name: "AOL", help: "Create an AOL app password", href: "https://help.aol.com/articles/Create-and-manage-app-password", domains: /^(?:aol|aim)\.com$/ },
  { id: "zoho", name: "Zoho", help: "Create a Zoho app password", href: "https://help.zoho.com/portal/en/kb/accounts/manage-your-zoho-account/security/articles/app-passwords", domains: /^zoho\.[a-z.]+$/ },
]

function accountRow(account: AccountEntry, actions: Actions, several: boolean): HTMLElement {
  const { id, address } = account.info, renewing = renewal.account === id
  return el("div", { class: "set-account", dataset: { key: id } }, el("div", { class: "set-row" },
    el("div", { class: "set-label" }, el("bdi", { dir: "ltr" }, address), account.trouble ? el("span", { class: "set-trouble" }, icon("alert", 14), account.trouble) : null,
      account.needs_sign_in && !renewing ? el("button", { class: "pill set-renew", type: "button", onClick: () => actions.renewAccount(account) }, renewLabel(account)) : null),
    several ? el("button", { class: "set-pick", type: "button", "aria-haspopup": "menu", "aria-label": `Group for ${address}, ${groupOf(account)}`, onClick: (ev: MouseEvent) => openMenu(ev.currentTarget as HTMLElement, address, groupMenu(account, actions), "end") }, groupOf(account), icon("chevronDown", 13)) : null,
    several ? el("span", { class: "set-inline", "aria-hidden": "true" }, "In Inbox") : null,
    several ? toggle(`Show ${address} in Inbox`, account.in_inbox !== false, (on) => void actions.setInInbox(id, on), `in-inbox-${id}`) : null,
    el("button", { class: "icon-btn", type: "button", "aria-haspopup": "menu", "aria-label": `More for ${address}`, dataset: { tip: "More" }, onClick: (ev: MouseEvent) => openMenu(ev.currentTarget as HTMLElement, address, accountMenu(account, actions), "end") }, icon("more", 18))),
  renewing ? renewForm(account, actions) : null)
}

/** The account stays as it is. Only the way in is new. */
function renewForm(account: AccountEntry, actions: Actions): HTMLElement {
  const provider = PROVIDERS.find((other) => other.id === account.provider), { address, id } = account.info
  const close = () => { Object.assign(renewal, emptyRenewal); repaint?.() }
  return el("form", {
    class: "set-form is-renewal", id: "renew-form",
    onKeydown: (ev: KeyboardEvent) => { if (ev.key === "Escape") { ev.stopPropagation(); close() } },
    onSubmit: async (ev: SubmitEvent) => {
      ev.preventDefault()
      if (renewal.busy || !renewal.password.trim() || !provider) return
      Object.assign(renewal, { busy: true, error: "" })
      repaint?.()
      try {
        await actions.addAccount(provider.id, address, renewal.password)
        if (renewal.account === id) Object.assign(renewal, emptyRenewal)
      } catch (err) {
        if (!(err instanceof Error && err.name === "AuthError")) renewal.error = err instanceof Error ? err.message : "Couldn’t save the app password. Try again."
      }
      renewal.busy = false
      repaint?.()
    },
  },
  el("label", { class: "set-field" }, el("span", null, "New app password"), el("input", {
    class: "set-input", id: "renew-password", name: "password", type: "password", autocomplete: "new-password", required: true, value: renewal.password,
    onInput: (ev: Event) => { renewal.password = (ev.currentTarget as HTMLInputElement).value } })),
  provider ? el("p", { class: "set-note" }, el("a", { href: provider.href, target: "_blank", rel: "noopener noreferrer" }, provider.help), ". The old one stops working when you change the password of your account.") : null,
  renewal.error ? el("p", { class: "set-problem", role: "alert" }, icon("alert", 15), el("span", null, renewal.error)) : null,
  el("div", { class: "set-actions" }, el("button", { class: "solid", type: "submit", disabled: renewal.busy }, renewal.busy ? "Checking…" : "Save"),
    el("button", { class: "pill", type: "button", disabled: renewal.busy, onClick: close }, "Cancel")))
}

function ownerName(state: AppState, actions: Actions): HTMLElement {
  const save = async () => {
    if (owner.name === null || owner.busy) return
    owner.busy = true
    // What could not be saved stays in the field.
    await actions.setName(owner.name).then(() => { owner.name = null }, () => {})
    owner.busy = false
    repaint?.()
  }
  return el("section", { class: "set-block" }, el("div", { class: "set-rows" }, el("div", { class: "set-row" },
    el("label", { class: "set-label", for: "owner-name" }, "Your name", el("span", null, "People see it next to your address. Leave it empty to show only the address.")),
    el("input", {
      class: "set-input is-name", id: "owner-name", name: "name", type: "text", autocomplete: "name", spellcheck: "false", maxlength: "100", placeholder: "Not set", value: owner.name ?? state.dir?.name ?? "",
      onInput: (ev: Event) => { owner.name = (ev.currentTarget as HTMLInputElement).value },
      onKeydown: (ev: KeyboardEvent) => { if (ev.key === "Enter" && !ev.isComposing) (ev.currentTarget as HTMLInputElement).blur() },
      onBlur: () => void save(),
    }))))
}

function accountForm(actions: Actions, first: boolean): HTMLElement {
  const help = PROVIDERS.find((provider) => provider.id === form.provider), field = (label: string, control: HTMLElement) => el("label", { class: "set-field" }, el("span", null, label), control)
  const input = (id: "address" | "password" | "alias", more: Record<string, unknown>) => el("input", {
    class: "set-input", id: `account-${id}`, name: id, value: form[id], spellcheck: "false", autocapitalize: "off", ...more,
    onInput: (ev: Event) => {
      form[id] = (ev.currentTarget as HTMLInputElement).value
      if (id !== "address") return
      // The address usually says who the provider is.
      const domain = form.address.trim().toLowerCase().split("@")[1] ?? "", known = PROVIDERS.find((provider) => provider.domains.test(domain))?.id
      if (known) Object.assign(form, { provider: known, picked: false })
      else if (!form.picked) form.provider = ""
      repaint?.()
    },
  })
  const provider = el("select", { class: "set-input", id: "account-provider", name: "provider", required: true, onChange: (ev: Event) => { Object.assign(form, { provider: (ev.currentTarget as HTMLSelectElement).value, picked: true }); repaint?.() } },
    el("option", { value: "" }, "Choose a provider"), ...PROVIDERS.map(({ id, name }) => el("option", { value: id, selected: id === form.provider }, name)))
  return el("form", {
    class: "set-form", id: "account-form",
    onSubmit: async (ev: SubmitEvent) => {
      ev.preventDefault()
      if (form.busy || !form.provider) return
      Object.assign(form, { busy: true, error: "" })
      repaint?.()
      try {
        await actions.addAccount(form.provider, form.address.trim(), form.password, form.provider === "icloud" ? form.alias.trim() || undefined : undefined)
        Object.assign(form, emptyForm)
      } catch (err) {
        if (!(err instanceof Error && err.name === "AuthError")) form.error = err instanceof Error ? err.message : "Pigeon couldn’t add this account. Check the details and try again."
      }
      form.busy = false
      repaint?.()
    },
  },
  field("Email", input("address", { type: "email", inputmode: "email", autocomplete: "email", placeholder: "name@example.com", required: true })),
  field("Provider", provider),
  field("App password", input("password", { type: "password", autocomplete: "new-password", required: true })),
  form.provider === "icloud" ? field("Custom address (optional)", input("alias", { type: "email", inputmode: "email", placeholder: "alias@icloud.com" })) : null,
  el("p", { class: "set-note" }, help ? el("a", { href: help.href, target: "_blank", rel: "noopener noreferrer" }, help.help) : "For Google Workspace, choose Google", ". Your passkey encrypts it on the server."),
  form.error ? el("p", { class: "set-problem", role: "alert" }, icon("alert", 15), el("span", null, form.error)) : null,
  el("div", { class: "set-actions" }, el("button", { class: "solid", type: "submit", disabled: form.busy }, form.busy ? "Adding account…" : "Add account"),
    first ? null : el("button", { class: "pill", type: "button", disabled: form.busy, onClick: () => { Object.assign(form, emptyForm); repaint?.() } }, "Cancel")))
}

function accounts(state: AppState, actions: Actions): HTMLElement[] {
  const all = state.dir?.accounts ?? [], several = all.length > 1, adding = form.open || !all.length
  const outlook = state.info?.outlook ? el("button", { class: "pill", type: "button", onClick: () => void actions.connectOutlook() }, "Connect Outlook") : null
  return [
    all.length ? ownerName(state, actions) : null,
    all.length ? el("section", { class: "set-block" }, several ? el("div", { class: "set-columns" }, el("span", null, "Group"), el("span", null, "In Inbox")) : null,
      el("div", { class: "set-rows" }, ...all.map((account) => accountRow(account, actions, several))),
      several ? el("p", { class: "set-note" }, "Turn an account off to keep its mail out of Inbox. You’ll still find it in its group and in search.") : null) : null,
    adding ? el("section", { class: "set-block" }, el("h3", { class: "set-title" }, "Add account"), accountForm(actions, !all.length),
      outlook ? el("div", { class: "set-actions is-apart" }, outlook) : null)
      : el("div", { class: "set-actions" }, el("button", { class: "pill", type: "button", id: "add-account", onClick: () => { form.open = true; repaint?.(); document.getElementById("account-address")?.focus() } }, icon("plus", 15), "Add account"),
        outlook),
  ].filter((node): node is HTMLElement => node !== null)
}

// Sorting

async function loadRules(actions: Actions, action: "read" | "undo" | "reset"): Promise<void> {
  const run = ++sorting.run
  window.clearTimeout(sorting.timer)
  Object.assign(sorting, { busy: true, error: "" })
  try {
    const rules = await actions.sortingRules(action)
    if (run !== sorting.run) return
    sorting.rules = rules
    // A lesson that is being learned shows up here by itself.
    if (rules.lessons.some((lesson) => lesson.waiting)) sorting.timer = window.setTimeout(() => void loadRules(actions, "read"), 4000)
  } catch (err) {
    if (run !== sorting.run) return
    sorting.error = err instanceof Error && err.name === "AuthError" ? "" : "Couldn’t load your sorting rules. Check your connection and try again."
  }
  sorting.busy = false
  repaint?.()
}

function daysAgo(days: number): string {
  const date = new Date()
  date.setDate(date.getDate() - days)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

async function askEarlier(body: Parameters<typeof historyRequest>[0]): Promise<void> {
  const run = ++earlier.run
  window.clearTimeout(earlier.timer)
  Object.assign(earlier, { busy: body.action !== "status", error: "" })
  repaint?.()
  try {
    const result = await historyRequest(body)
    if (run !== earlier.run) return
    earlier.result = result
    if (result.since && result.state === "estimated") earlier.since = result.since
  } catch (err) {
    if (run !== earlier.run) return
    earlier.error = err instanceof Error ? err.message : "Couldn’t reach Pigeon. Try again."
  }
  earlier.busy = false
  repaint?.()
  if (earlier.result.state === "running" && repaint) earlier.timer = window.setTimeout(() => void askEarlier({ action: "status" }), 3000)
}

function sortingPage(actions: Actions): HTMLElement[] {
  const { rules } = sorting, { result } = earlier, n = (count: number) => count.toLocaleString("en-US"), messages = (count: number) => `${n(count)} ${count === 1 ? "message" : "messages"}`
  const running = result.state === "running", lessons = rules?.lessons ?? []
  const learned = lessons.length ? block("Learned from you", null, ...lessons.map((lesson) => el("div", { class: "set-text", dataset: { key: lesson.id } },
    el("p", null, lesson.note ?? `Moved to ${lesson.to}`),
    el("span", null, [lesson.subject ? `“${lesson.subject}”` : "No subject", lesson.waiting ? "Learning from this" : lesson.note === null ? "Only this message moved" : new Date(lesson.at).toLocaleDateString("en-US", { month: "short", day: "numeric" })].join(" · "))))) : null
  return [
    el("p", { class: "set-lead" }, "When a message is in the wrong place, drag it onto the right filter, or choose Change category in its menu. Pigeon rewrites these rules so similar mail goes there too."),
    ...(rules ? [
      learned,
      block("What goes where", null, ...rules.categories.map((category) => el("div", { class: "set-text" }, el("p", null, category.name), el("span", null, category.text)))),
      block("Rules", null, ...rules.rules.map((rule) => el("div", { class: "set-text" }, el("span", null, rule)))),
      rules.undo || rules.changed ? el("div", { class: "set-actions" },
        rules.undo ? el("button", { class: "pill", type: "button", disabled: sorting.busy, onClick: () => void loadRules(actions, "undo") }, "Undo last change") : null,
        rules.changed ? el("button", { class: "pill", type: "button", disabled: sorting.busy, onClick: () => void loadRules(actions, "reset") }, "Start over") : null) : null,
    ] : sorting.error ? [] : [el("p", { class: "list-wait" }, "Loading…")]),
    sorting.error ? el("p", { class: "set-problem", role: "alert" }, icon("alert", 15), el("span", null, sorting.error), el("button", { class: "text-btn", type: "button", onClick: () => void loadRules(actions, "read") }, "Try again")) : null,
    el("section", { class: "set-block" }, el("h3", { class: "set-title" }, "Sort earlier mail"), el("div", { class: "set-rows" },
      running ? line(`${n(result.done)} of ${n(result.total)} sorted`, el("button", { class: "pill", type: "button", disabled: earlier.busy, onClick: () => void askEarlier({ action: "cancel", id: result.id }) }, "Stop sorting"), "Sorting continues while Pigeon is open on any device")
        : el("div", { class: "set-row" }, el("label", { class: "set-label", for: "sort-since" }, "Mail since"),
          el("input", { class: "set-input is-date", type: "date", id: "sort-since", max: daysAgo(0), value: earlier.since, disabled: earlier.busy, onChange: (ev: Event) => { earlier.since = (ev.currentTarget as HTMLInputElement).value; earlier.result = idle; repaint?.() } }),
          result.state === "estimated" && result.total > 0
            ? el("button", { class: "solid", type: "button", disabled: earlier.busy, onClick: () => void askEarlier({ action: "start", id: result.id }) }, `Sort ${messages(result.total)}`)
            : el("button", { class: "pill", type: "button", disabled: earlier.busy || !earlier.since, onClick: () => void askEarlier({ action: "estimate", since: earlier.since }) }, earlier.busy ? "Counting…" : "Count messages"))),
      el("p", { class: "set-note", role: "status" }, running ? "" : result.state === "estimated" ? (result.total ? `About ${new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 }).format(result.estimatedUSD)}.${result.unavailable ? ` ${result.unavailable} ${result.unavailable === 1 ? "account" : "accounts"} couldn’t be reached.` : ""}` : "Everything since then is already sorted.")
        : result.state === "completed" ? `The last run sorted ${messages(result.done)}${result.failed ? `. ${n(result.failed)} couldn’t be sorted. Count again to retry them` : ""}.` : result.state === "cancelled" ? `Stopped after ${messages(result.done)}.` : "Counting mail that has no filter yet is free."),
      earlier.error ? el("p", { class: "set-problem", role: "alert" }, icon("alert", 15), el("span", null, earlier.error)) : null),
    el("p", { class: "set-note" }, "For each move, Pigeon sends the sender’s name and domain, the subject and the first lines to Sonnet through OpenRouter. Sorting sends the domain, a filtered subject and a short preview. Links, addresses and long numbers are removed, and nothing is kept there."),
  ].filter((node): node is HTMLElement => node !== null)
}

// The dialog

function page(state: AppState, actions: Actions): HTMLElement {
  const open = state.settingsOpen || "general"
  const content = open === "general" ? general(state, actions) : open === "accounts" ? accounts(state, actions) : open === "sorting" ? sortingPage(actions)
    : [kept("tracked-page", [state.dir?.accounts.length], () => renderTracking(state))]
  return el("div", { class: "set-page", dataset: { key: open } }, ...content)
}

export function renderSettings(state: AppState, actions: Actions): HTMLElement {
  const open = state.settingsOpen || "general"
  if (!earlier.since) earlier.since = daysAgo(29)
  const dialog = el("div", { class: "settings", role: "dialog", "aria-modal": "true", "aria-label": "Settings" },
    el("nav", { class: "set-nav", "aria-label": "Settings" }, ...PAGES.map(({ id, name, symbol }) => el("button", {
      class: `nav-row${id === open ? " is-active" : ""}`, type: "button", "aria-current": id === open ? "page" : undefined, onClick: () => actions.openSettings(id) }, icon(symbol, 17), el("span", { class: "nav-name" }, name)))),
    el("div", { class: "set-body" }, el("h3", { class: "set-head" }, PAGES.find(({ id }) => id === open)!.name), page(state, actions)),
    el("button", { class: "icon-btn set-close", type: "button", "aria-label": "Close Settings", dataset: { tip: "Close", keys: "Esc" }, onClick: () => actions.closeSettings() }, icon("close", 18)))
  repaint = () => {
    const now = document.querySelector<HTMLElement>(".set-page")
    if (now && state.settingsOpen) patch(now, page(state, actions))
  }
  if (open === "sorting" && !sorting.rules && !sorting.busy) {
    void loadRules(actions, "read")
    void askEarlier({ action: "status" })
  }
  return el("div", { class: "scrim is-center", onMousedown: (ev: MouseEvent) => { if (ev.target === ev.currentTarget) actions.closeSettings() } }, dialog)
}
