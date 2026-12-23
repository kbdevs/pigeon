/** How long Undo stays, the same as in the iPhone app. */
export const UNDO_MS = 5000

interface Held {
  /** Does it for real. `leaving` means the page is closing, so nothing can wait for an answer. */
  commit: (leaving: boolean) => void
  undo: () => void
  timer: number
}

// Nothing here has left this page yet. The server hears about it when Undo is gone, or when the page closes before that.
const held: Held[] = []

function take(entry: Held): boolean {
  const at = held.indexOf(entry)
  if (at < 0) return false
  held.splice(at, 1)
  window.clearTimeout(entry.timer)
  return true
}

/** Waits before it commits. Returns the undo. */
export function hold(commit: (leaving: boolean) => void, undo: () => void): () => void {
  const entry: Held = { commit, undo, timer: 0 }
  entry.timer = window.setTimeout(() => { if (take(entry)) commit(false) }, UNDO_MS)
  held.push(entry)
  return () => { if (take(entry)) undo() }
}

/** Takes back the latest thing that still can be. */
export function undoLatest(): boolean {
  const entry = held[held.length - 1]
  if (!entry || !take(entry)) return false
  entry.undo()
  return true
}

export const holding = (): boolean => held.length > 0

export function commitHeld(leaving = false): void {
  for (const entry of [...held]) if (take(entry)) entry.commit(leaving)
}

/** After signing out there is no one left to do it for. */
export function dropHeld(): void {
  for (const entry of [...held]) take(entry)
}
