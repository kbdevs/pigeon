/** What the Mac app’s menus and window may ask of this page. */
export interface MacPage {
  /** One letter is a command of the list, the same as its key. */
  run: (command: string) => void
  /** Starts a message from a mailto: link. */
  write: (link: string) => void
  /** Sends and saves what is still waiting. False means something needs a look before the app may quit. */
  finish: () => Promise<boolean>
  /** Nothing is open or half done, so a newer version of this page can take over. */
  resting: () => boolean
}

type Ask = "signIn" | "signedOut" | "drag" | "zoom"

// The app shows this page in a window of its own and leaves this way back to itself.
const app = (window as { webkit?: { messageHandlers?: { pigeon?: { postMessage: (message: unknown) => Promise<unknown> } } } }).webkit?.messageHandlers?.pigeon

export const inMacApp = app !== undefined

/** Asks the app for something a page can’t do. It fails with the reason in words. */
export async function askMacApp(ask: Ask): Promise<void> {
  try {
    await app?.postMessage({ do: ask })
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err))
  }
}

export function connectMacApp(page: MacPage): void {
  if (!inMacApp) return
  document.documentElement.dataset.app = "mac"
  Object.assign(window, { pigeon: page })
  // The bar at the top moves the window, like every title bar. Two clicks do what the Mac’s settings say.
  document.addEventListener("mousedown", (ev) => {
    const on = ev.target as Element
    if (ev.button || ev.clientY > 52 || on.closest("button, input, textarea, a, [role=menu], .composer") || !on.closest(".bar, .shell.is-centered")) return
    ev.preventDefault()
    void askMacApp(ev.detail === 2 ? "zoom" : "drag").catch(() => {})
  })
}
