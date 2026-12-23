import AppKit
import AuthenticationServices
import Network
import SwiftUI
import WebKit

/// The website in a window of its own. What a page can’t do happens here: passkeys, saving files, opening links elsewhere and waiting before the app quits.
@MainActor
final class MailWindow: NSObject {
    private let endpoint: ServerEndpoint
    private let client: MailClient
    private let keychain = SessionKeychain()
    private let window = PigeonWindow()
    private let page: PageView
    private let cover = NSHostingView(rootView: Unreachable {})
    private var loaded = Date.now
    private var saving: [ObjectIdentifier: (written: URL, place: URL)] = [:]
    private var outlook: OutlookWindow?

    init(endpoint: ServerEndpoint) {
        self.endpoint = endpoint
        client = MailClient(endpoint: endpoint)
        let setup = WKWebViewConfiguration()
        // No mail and no session is written to this Mac’s disk. The session waits in the Keychain.
        setup.websiteDataStore = .nonPersistent()
        setup.preferences.tabFocusesLinks = true
        setup.mediaTypesRequiringUserActionForPlayback = .all
        page = PageView(frame: .zero, configuration: setup)
        super.init()

        setup.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "pigeon")
        setup.userContentController.addUserScript(WKUserScript(source: keepSettings(), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        page.navigationDelegate = self
        page.uiDelegate = self
        page.allowsLinkPreview = false
        page.underPageBackgroundColor = PigeonWindow.color
        // Without this, a web view is white until the page has loaded.
        page.setValue(false, forKey: "drawsBackground")
        #if DEBUG
        page.isInspectable = true
        #endif

        let content = NSView()
        for view in [page, cover] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
            NSLayoutConstraint.activate([
                view.topAnchor.constraint(equalTo: content.topAnchor), view.bottomAnchor.constraint(equalTo: content.bottomAnchor),
                view.leadingAnchor.constraint(equalTo: content.leadingAnchor), view.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            ])
        }
        cover.rootView = Unreachable { [weak self] in self?.load() }
        cover.isHidden = true
        window.contentView = content
        window.delegate = self
        window.initialFirstResponder = page
        watchConnection()
    }

    func show() {
        window.makeKeyAndOrderFront(nil)
        if !page.isHidden { window.makeFirstResponder(page) }
    }

    // Loading

    /// Opens the mailbox with the saved session, or the sign-in page when there is none.
    func open() async {
        if let session = try? keychain.load(origin: endpoint.origin) { await use(session) }
        load()
    }

    private func load() {
        loaded = .now
        page.load(URLRequest(url: endpoint.url, timeoutInterval: 30))
    }

    private func reach(_ reached: Bool) {
        cover.isHidden = reached
        page.isHidden = !reached
        window.makeFirstResponder(reached ? page : cover)
    }

    private func watchConnection() {
        Task { [weak self] in
            for await path in NWPathMonitor() {
                guard let self else { return }
                if path.status == .satisfied, !cover.isHidden { load() }
            }
        }
    }

    /// Somebody came back to Pigeon. A window that was open since yesterday gets today’s version, unless something is open in it.
    func returned() {
        guard cover.isHidden else { return load() }
        guard loaded.distance(to: .now) > 12 * 3600 else { return }
        Task { if await ask("return window.pigeon?.resting()") == true { load() } }
    }

    // Talking to the page

    /// The page answers with yes or no, or with nothing while it isn’t there.
    @discardableResult
    private func ask(_ script: String, _ values: [String: Any] = [:]) async -> Bool? {
        try? await page.callAsyncJavaScript(script, arguments: values, in: nil, contentWorld: .page) as? Bool
    }

    func run(_ command: String) {
        Task { await ask("window.pigeon?.run(command)", ["command": command]) }
    }

    private var leaving: CheckedContinuation<Bool, Never>?

    /// Lets the page send and save what is left. False means something needs a look first.
    func finish() async -> Bool {
        guard cover.isHidden, leaving == nil else { return true }
        let limit = Task {
            do { try await Task.sleep(for: .seconds(20)) } catch { return }
            answer(false)
        }
        Task { answer(await ask("return await window.pigeon?.finish()") ?? true) }
        defer { limit.cancel() }
        return await withCheckedContinuation { leaving = $0 }
    }

    private func answer(_ done: Bool) {
        leaving?.resume(returning: done)
        leaving = nil
    }

    /// The page’s few settings, such as the layout, outlast the app. They hold no mail.
    private static let settings = "page"

    private func keepSettings() -> String {
        let kept = UserDefaults.standard.dictionary(forKey: Self.settings) as? [String: String] ?? [:]
        let json = { (value: any Encodable) in (try? JSONEncoder().encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? "{}" }
        return """
        if (location.origin === \(json(endpoint.origin))) {
          for (const [key, value] of Object.entries(\(json(kept)))) if (localStorage.getItem(key) === null) localStorage.setItem(key, value)
          const { setItem } = Storage.prototype
          Storage.prototype.setItem = function (key, value) {
            setItem.call(this, key, value)
            if (this === localStorage) window.webkit.messageHandlers.pigeon.postMessage({ do: "keep", key: String(key), value: String(value) }).catch(() => {})
          }
        }
        """
    }

    private func keep(_ key: String, _ value: String) {
        guard key.hasPrefix("pigeon."), value.utf8.count < 20_000 else { return }
        var kept = UserDefaults.standard.dictionary(forKey: Self.settings) as? [String: String] ?? [:]
        kept[key] = value
        UserDefaults.standard.set(kept, forKey: Self.settings)
    }

    // Signing in

    private func use(_ session: String) async {
        guard let cookie = Self.cookie(session, for: endpoint.url) else { return }
        await page.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
    }

    /// The same cookie the server gives a browser. Scripts can’t read it, and no other site gets it.
    static func cookie(_ session: String, for url: URL) -> HTTPCookie? {
        let parts = session.split(separator: "=", maxSplits: 1).map(String.init)
        guard parts.count == 2, let host = url.host else { return nil }
        return HTTPCookie(properties: [
            .name: parts[0], .value: parts[1], .domain: host, .path: "/", .secure: "TRUE",
            HTTPCookiePropertyKey("HttpOnly"): "TRUE", .sameSitePolicy: HTTPCookieStringPolicy.sameSiteStrict,
        ])
    }

    /// A page inside an app can’t use the website’s passkey, so the browser does that part. Returns what went wrong, if anything.
    private func signIn() async -> String? {
        do {
            let proof = try await PasskeyAuthenticator(window: window, endpoint: endpoint).authenticate()
            await use(try await client.exchange(code: proof.code, verifier: proof.verifier))
            NSApp.activate()
            return nil
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
            return "Sign-in canceled. Try again when you’re ready."
        } catch {
            return error.localizedDescription
        }
    }

    private func signedOut() async {
        try? keychain.clear(origin: endpoint.origin)
        let cookies = page.configuration.websiteDataStore.httpCookieStore
        for cookie in await cookies.allCookies() { await cookies.deleteCookie(cookie) }
    }

    // Outlook

    /// Microsoft’s sign-in gets its own window, so there is always a way out of it. It ends with a link back to Pigeon.
    private func connectOutlook(_ url: URL) {
        outlook?.close()
        outlook = OutlookWindow(url: url, home: endpoint.url, over: window) { [weak self] back in
            guard let self, let answer = back.fragment else { return }
            Task { await self.ask("location.hash = answer; location.reload()", ["answer": answer]) }
        }
    }
}

extension MailWindow: WKScriptMessageHandlerWithReply {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        let from = message.frameInfo, home = endpoint.url
        guard from.isMainFrame, from.securityOrigin.protocol == home.scheme, from.securityOrigin.host == home.host, from.securityOrigin.port == home.port ?? 0,
              let request = message.body as? [String: String] else { return (nil, "Pigeon can’t do this here.") }
        switch request["do"] {
        case "signIn":
            if let problem = await signIn() { return (nil, problem) }
        case "signedOut": await signedOut()
        case "keep": keep(request["key"] ?? "", request["value"] ?? "")
        case "drag": window.drag()
        case "zoom": window.doubleClicked()
        default: return (nil, "This version of Pigeon can’t do this. Update the app.")
        }
        return (true, nil)
    }
}

extension MailWindow: WKNavigationDelegate, WKUIDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        if action.shouldPerformDownload { return .download }
        guard let url = action.request.url else { return .cancel }
        // A link that asks for a new window has no frame. That window is the browser, even for Pigeon’s own address.
        guard let frame = action.targetFrame else {
            if Destination.of(url, mainFrame: true, clicked: true, home: endpoint.url) == .newMessage { write(url) } else if ["http", "https", "tel", "sms", "facetime"].contains(url.scheme) { NSWorkspace.shared.open(url) }
            return .cancel
        }
        switch Destination.of(url, mainFrame: frame.isMainFrame, clicked: action.navigationType == .linkActivated, home: endpoint.url) {
        case .here: return .allow
        case .browser: NSWorkspace.shared.open(url)
        case .newMessage: write(url)
        case .outlook: connectOutlook(url)
        case .nowhere: break
        }
        return .cancel
    }

    private func write(_ link: URL) {
        Task { await ask("window.pigeon?.write(link)", ["link": link.absoluteString]) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard response.isForMainFrame, let status = (response.response as? HTTPURLResponse)?.statusCode, status >= 400 else { return .allow }
        reach(false)
        return .cancel
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        reach(true)
        fullScreenChanged()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let error = error as NSError
        // What went to the browser instead was never meant to load here. WebKit calls that error 102.
        guard error.code != NSURLErrorCancelled, (error.domain, error.code) != ("WebKitErrorDomain", 102) else { return }
        reach(false)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load() }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.prompt = "Attach"
        return await panel.beginSheetModal(for: window) == .OK ? panel.urls : nil
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
}

extension MailWindow: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = AttachmentFile.filename(suggestedFilename)
        panel.directoryURL = .downloadsDirectory
        guard await panel.beginSheetModal(for: window) == .OK, let place = panel.url else { return nil }
        // WebKit only writes to a file that isn’t there yet. The panel has already asked about one with the same name.
        let written = URL.temporaryDirectory.appending(path: UUID().uuidString)
        saving[ObjectIdentifier(download)] = (written, place)
        return written
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let (written, place) = saving.removeValue(forKey: ObjectIdentifier(download)) else { return }
        do {
            try Self.settle(written, at: place)
        } catch {
            saveFailed(place.lastPathComponent, error)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        // Without a name here, somebody closed the panel.
        guard let (written, place) = saving.removeValue(forKey: ObjectIdentifier(download)) else { return }
        try? FileManager.default.removeItem(at: written)
        saveFailed(place.lastPathComponent, error)
    }

    /// Puts the finished file in its place and marks it as one that came by email, so macOS checks programs before they open.
    static func settle(_ written: URL, at place: URL) throws {
        var file = written, marks = URLResourceValues()
        marks.quarantineProperties = [kLSQuarantineTypeKey as String: kLSQuarantineTypeEmailAttachment as String, kLSQuarantineAgentNameKey as String: "Pigeon"]
        try file.setResourceValues(marks)
        if FileManager.default.fileExists(atPath: place.path) {
            _ = try FileManager.default.replaceItemAt(place, withItemAt: file)
        } else {
            try FileManager.default.moveItem(at: file, to: place)
        }
    }

    private func saveFailed(_ name: String, _ error: Error) {
        let alert = NSAlert()
        alert.messageText = "Couldn’t save “\(name)”"
        alert.informativeText = "\(error.localizedDescription) Try another folder."
        alert.beginSheetModal(for: window)
    }
}

extension MailWindow: NSWindowDelegate {
    // In full screen the empty toolbar would lie on top of the page and take its clicks.
    func windowWillEnterFullScreen(_ notification: Notification) { window.toolbar?.isVisible = false }
    func windowDidEnterFullScreen(_ notification: Notification) { fullScreenChanged() }
    func windowWillExitFullScreen(_ notification: Notification) { fullScreenChanged(to: false) }
    func windowDidExitFullScreen(_ notification: Notification) { window.toolbar?.isVisible = true }

    private func fullScreenChanged(to full: Bool? = nil) {
        let full = full ?? window.styleMask.contains(.fullScreen)
        Task { await ask("document.documentElement.toggleAttribute('data-full', full)", ["full": full]) }
    }
}
