import AppKit
import SwiftUI
import WebKit

/// The page reaches up to the top edge, with the window’s buttons in its bar.
final class PigeonWindow: NSWindow {
    static let color = NSColor(srgbRed: 10 / 255, green: 10 / 255, blue: 10 / 255, alpha: 1)
    private var pressed: NSEvent?

    init() {
        super.init(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        title = "Pigeon"
        titleVisibility = .hidden
        titlebarAppearsTransparent = true
        titlebarSeparatorStyle = .none
        // An empty toolbar moves the window’s buttons down to the middle of the page’s bar.
        toolbar = NSToolbar(identifier: "Pigeon")
        toolbar?.allowsUserCustomization = false
        toolbarStyle = .unified
        backgroundColor = Self.color
        collectionBehavior = .fullScreenPrimary
        isReleasedWhenClosed = false
        contentMinSize = NSSize(width: 720, height: 480)
        center()
        setFrameAutosaveName("Pigeon")
    }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown { pressed = event }
        super.sendEvent(event)
    }

    /// The page says that the press was on an empty part of its bar. That takes a moment, so the button may be up again.
    func drag() {
        guard let pressed, NSEvent.pressedMouseButtons & 1 == 1 else { return }
        performDrag(with: pressed)
    }

    /// Does what “Double-click a window’s title bar to” says in System Settings.
    func doubleClicked() {
        switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
        case "None": break
        case "Minimize": performMiniaturize(nil)
        default: performZoom(nil)
        }
    }
}

/// A web view without the menu items that only make sense in a browser.
final class PageView: WKWebView {
    private static let browserOnly = Set(["Reload", "GoBack", "GoForward", "OpenLinkInNewWindow", "OpenImageInNewWindow", "OpenFrameInNewWindow", "DownloadLinkedFile", "DownloadImage"]
        .map { "WKMenuItemIdentifier" + $0 })

    // A see-through view would move the window from anywhere in the page’s bar, also from its buttons.
    override var mouseDownCanMoveWindow: Bool { false }

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        menu.items.removeAll { Self.browserOnly.contains($0.identifier?.rawValue ?? "") }
        while menu.items.first?.isSeparatorItem == true { menu.items.removeFirst() }
        while menu.items.last?.isSeparatorItem == true { menu.items.removeLast() }
    }
}

/// Takes the page’s place while the server can’t be reached.
struct Unreachable: View {
    let again: () -> Void

    var body: some View {
        VStack(spacing: 5) {
            Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 92, height: 92).padding(.bottom, 10)
            Text("Couldn’t reach Pigeon").font(.system(size: 17, weight: .semibold))
            Text("Check your connection and try again.").foregroundStyle(.secondary)
            Button("Try again", action: again).keyboardShortcut(.defaultAction).controlSize(.large).padding(.top, 14)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: PigeonWindow.color))
    }
}

/// Microsoft’s sign-in page. Nothing else opens here, and nothing in it can talk to the mailbox.
@MainActor
final class OutlookWindow: NSObject, WKNavigationDelegate {
    private let window: NSWindow
    private let page: WKWebView
    private let home: URL
    private let back: (URL) -> Void

    init(url: URL, home: URL, over parent: NSWindow, back: @escaping (URL) -> Void) {
        self.home = home
        self.back = back
        let setup = WKWebViewConfiguration()
        setup.websiteDataStore = .nonPersistent()
        page = WKWebView(frame: .zero, configuration: setup)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 520, height: 680), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        super.init()
        window.title = "Connect Outlook"
        window.isReleasedWhenClosed = false
        window.contentView = page
        window.setFrameOrigin(NSPoint(x: parent.frame.midX - window.frame.width / 2, y: parent.frame.midY - window.frame.height / 2))
        page.navigationDelegate = self
        page.load(URLRequest(url: url))
        window.makeKeyAndOrderFront(nil)
    }

    func close() { window.close() }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if url.host == home.host, url.scheme == home.scheme {
            close()
            back(url)
            return .cancel
        }
        if action.targetFrame == nil {
            NSWorkspace.shared.open(url)
            return .cancel
        }
        return url.scheme == "https" || url.scheme == "about" ? .allow : .cancel
    }
}
