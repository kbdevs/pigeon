import AppKit

@main
@MainActor
final class PigeonApp: NSObject, NSApplicationDelegate {
    private var mail: MailWindow?
    private var leaving = false

    static func main() {
        let app = NSApplication.shared, delegate = PigeonApp()
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // The unit tests run inside the app and need none of this.
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
        NSApp.appearance = NSAppearance(named: .darkAqua)
        NSWindow.allowsAutomaticWindowTabbing = false
        // Safari checks spelling in text fields. A web view only does when it is asked to.
        UserDefaults.standard.register(defaults: ["WebContinuousSpellCheckingEnabled": true])
        NSApp.mainMenu = Menus.bar(target: self)
        let mail = MailWindow(endpoint: Self.endpoint)
        self.mail = mail
        mail.show()
        NSApp.activate()
        Task { await mail.open() }
    }

    private static var endpoint: ServerEndpoint {
        #if DEBUG
        // Lets a test copy open the website from this Mac: -origin http://127.0.0.1:8802
        if let origin = UserDefaults.standard.string(forKey: "origin"), let local = ServerEndpoint(testing: origin) { return local }
        #endif
        return ServerEndpoint.pigeon
    }

    func applicationDidBecomeActive(_ notification: Notification) { mail?.returned() }

    // Closing the window keeps Pigeon in the Dock, like Mail. A click there brings it back as it was.
    func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
        mail?.show()
        return false
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    /// Whatever still waits for Undo is sent, and what was typed is saved. If that fails, Pigeon stays open and shows it. A second try always quits.
    func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
        guard let mail, !leaving else { return .terminateNow }
        leaving = true
        Task {
            let done = await mail.finish()
            app.reply(toApplicationShouldTerminate: done)
            guard !done else { return }
            mail.show()
            try? await Task.sleep(for: .seconds(20))
            leaving = false
        }
        return .terminateLater
    }

    // Menus

    @objc func command(_ item: NSMenuItem) {
        guard let command = item.representedObject as? String else { return }
        mail?.show()
        mail?.run(command)
    }

    @objc func showWindow(_ item: NSMenuItem) { mail?.show() }
}
