import AppKit
import Foundation
import Testing
@testable import Pigeon

struct DestinationTests {
    private let home = URL(string: "https://pigeon.karstenpalmer.com/")!

    private func lead(_ link: String, mainFrame: Bool = true, clicked: Bool = false) -> Destination {
        Destination.of(URL(string: link)!, mainFrame: mainFrame, clicked: clicked, home: home)
    }

    @Test("The window shows Pigeon and nothing else")
    func onlyPigeon() {
        #expect(lead("https://pigeon.karstenpalmer.com/#code=1") == .here)
        for link in ["https://example.org/", "http://pigeon.karstenpalmer.com/", "https://pigeon.karstenpalmer.com:8443/", "https://pigeon.karstenpalmer.com.example.org/",
                     "https://someone@pigeon.karstenpalmer.com/", "https://login.microsoftonline.com.example.org/", "file:///etc/hosts", "javascript:alert(1)", "about:blank", "data:text/html,hi"] {
            #expect(lead(link) == .nowhere, "\(link)")
        }
    }

    @Test("A link somebody clicks opens in the browser, and an address starts a message here")
    func links() {
        #expect(lead("https://example.org/", clicked: true) == .browser)
        #expect(lead("https://example.org/", mainFrame: false, clicked: true) == .browser)
        #expect(lead("https://login.microsoftonline.com/", mainFrame: false, clicked: true) == .browser)
        #expect(lead("mailto:ada@example.org", mainFrame: false, clicked: true) == .newMessage)
        #expect(lead("tel:+15550100", clicked: true) == .browser)
        #expect(lead("file:///etc/hosts", clicked: true) == .nowhere)
    }

    @Test("An email is drawn in an empty frame and can’t load a page by itself")
    func frames() {
        #expect(lead("about:srcdoc", mainFrame: false) == .here)
        #expect(lead("https://pigeon.karstenpalmer.com/mail-images", mainFrame: false) == .here)
        #expect(lead("https://example.org/", mainFrame: false) == .nowhere)
    }

    @Test("Connecting Outlook gets a window of its own")
    func outlook() {
        #expect(lead("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=1") == .outlook)
    }
}

@MainActor
struct MailWindowTests {
    @Test("The saved session becomes a cookie no script and no other site can read")
    func cookie() throws {
        let cookie = try #require(MailWindow.cookie("crypt_session=abc=", for: URL(string: "https://pigeon.karstenpalmer.com")!))
        #expect((cookie.name, cookie.value, cookie.domain, cookie.path) == ("crypt_session", "abc=", "pigeon.karstenpalmer.com", "/"))
        #expect(cookie.isSecure && cookie.isHTTPOnly && cookie.isSessionOnly)
        #expect(cookie.sameSitePolicy == .sameSiteStrict)
        #expect(MailWindow.cookie("nonsense", for: URL(string: "https://pigeon.karstenpalmer.com")!) == nil)
    }

    @Test("A saved file replaces the one the panel asked about and is marked as mail")
    func savedFile() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let place = folder.appending(path: "Notes.pdf")
        for text in ["first", "second"] {
            let written = folder.appending(path: UUID().uuidString)
            try Data(text.utf8).write(to: written)
            try MailWindow.settle(written, at: place)
            #expect(try String(contentsOf: place, encoding: .utf8) == text)
        }
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["Notes.pdf"])
        let marks = try #require(try place.resourceValues(forKeys: [.quarantinePropertiesKey]).quarantineProperties)
        #expect(marks[kLSQuarantineTypeKey as String] as? String == kLSQuarantineTypeEmailAttachment as String)
    }

    @Test("No two menu commands share a shortcut")
    func shortcuts() {
        let items = Menus.bar(target: PigeonApp()).items.flatMap { $0.submenu?.items ?? [] }.filter { !$0.keyEquivalent.isEmpty }
        let keys = items.map { "\($0.keyEquivalent) \($0.keyEquivalentModifierMask.rawValue)" }
        #expect(Set(keys).count == keys.count)
        #expect(items.count > 20)
    }
}
