import type { DensityId, Prefs, TextSizeId, UiKind } from "./types"

const STORAGE_KEY = "pigeon.web.prefs.v1"

export const DEFAULT_PREFS: Prefs = { density: "default", textSize: 100, layout: "mail", images: true, unreadOnly: false }

export const DENSITIES: Array<{ id: DensityId; name: string; row: number }> = [
  { id: "compact", name: "Compact", row: 34 },
  { id: "default", name: "Default", row: 40 },
  { id: "roomy", name: "Roomy", row: 48 },
]

export const TEXT_SIZES: TextSizeId[] = [90, 100, 110, 125]

export function isUiKind(value: unknown): value is UiKind {
  return value === "mail" || value === "classic" || value === "zen"
}

export function loadPrefs(): Prefs {
  let saved: Partial<Prefs> = {}
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<Prefs> } catch { /* Start with the defaults. */ }
  return {
    density: DENSITIES.some((density) => density.id === saved.density) ? saved.density! : DEFAULT_PREFS.density,
    textSize: TEXT_SIZES.includes(saved.textSize as TextSizeId) ? saved.textSize! : DEFAULT_PREFS.textSize,
    layout: isUiKind(saved.layout) ? saved.layout : DEFAULT_PREFS.layout,
    images: saved.images !== false,
    unreadOnly: saved.unreadOnly === true,
  }
}

export function savePrefs(prefs: Prefs): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)) } catch { /* Private windows may refuse. */ }
}

export function applyPrefs(prefs: Prefs): void {
  const root = document.documentElement
  root.style.setProperty("--row", `${DENSITIES.find((density) => density.id === prefs.density)?.row ?? 40}px`)
  root.style.setProperty("--scale", String(prefs.textSize / 100))
}
