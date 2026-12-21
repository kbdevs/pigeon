import { isUiKind } from "./skins"
import type { DensityId, Prefs, TextSizeId } from "./types"

const STORAGE_KEY = "pigeon.web.prefs.v1"

export const DEFAULT_PREFS: Prefs = {
  density: "default",
  textSize: 100,
  layout: "mail",
}

export const DENSITIES: Array<{ id: DensityId; name: string; rowH: number }> = [
  { id: "compact", name: "Compact", rowH: 32 },
  { id: "default", name: "Default", rowH: 36 },
  { id: "roomy", name: "Roomy", rowH: 42 },
]

export const TEXT_SIZES: TextSizeId[] = [90, 100, 110, 125]

export function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_PREFS }
    const p = JSON.parse(raw) as Partial<Prefs>
    return {
      density: DENSITIES.some((d) => d.id === p.density) ? p.density! : DEFAULT_PREFS.density,
      textSize: TEXT_SIZES.includes(p.textSize as TextSizeId)
        ? (p.textSize as TextSizeId)
        : DEFAULT_PREFS.textSize,
      layout: isUiKind(p.layout) ? p.layout : DEFAULT_PREFS.layout,
    }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

export function savePrefs(prefs: Prefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function isDefaultPrefs(prefs: Prefs): boolean {
  return prefs.density === DEFAULT_PREFS.density && prefs.textSize === DEFAULT_PREFS.textSize
}

export function applyPrefs(prefs: Prefs): void {
  const rowH = DENSITIES.find((d) => d.id === prefs.density)?.rowH ?? 36
  const root = document.documentElement
  root.style.colorScheme = "dark"
  root.style.setProperty("--row-h", `${rowH}px`)
  root.style.setProperty("--scale", String(prefs.textSize / 100))
  root.dataset.skin = prefs.layout
}
