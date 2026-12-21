import Foundation
import Testing
@testable import Pigeon

struct PigeonTests {
    @Test
    func serverAddressIsFixedToPigeon() throws {
        let endpoint = try ServerEndpoint(ServerEndpoint.defaultOrigin)
        #expect(endpoint.origin == "https://pigeon.karstenpalmer.com")
        #expect(throws: MailClientError.self) { try ServerEndpoint("https://mail.example.com") }
        #expect(throws: MailClientError.self) { try ServerEndpoint("http://pigeon.karstenpalmer.com") }
    }

    @Test @MainActor
    func acceptsOnlyTheExactPasskeyCallback() {
        let code = String(repeating: "a", count: 43)
        #expect(PasskeyAuthenticator.code(from: URL(string: "pigeon-mail://auth?code=\(code)")!) == code)
        #expect(PasskeyAuthenticator.code(from: URL(string: "pigeon-mail://other?code=\(code)")!) == nil)
        #expect(PasskeyAuthenticator.code(from: URL(string: "pigeon-mail://auth?code=\(code)&extra=1")!) == nil)
        #expect(PasskeyAuthenticator.code(from: URL(string: "pigeon-mail://auth?code=\(code)%2F")!) == nil)
    }

    @Test
    func recipientInputKeepsNonemptyAddressesInOrder() {
        #expect(RecipientList.parse(" Ada@example.com,\n; Lin@example.com ") == ["Ada@example.com", "Lin@example.com"])
    }

    @Test
    func acceptsOnlySenderIconPaths() {
        for path in ["/sender-icons/a.png", "/sender-icons/a-9.png",
                     "/api/sender-icon/12345678-1234-abcd-9876-1234567890ab"] {
            #expect(MailClient.isValidSenderIconPath(path))
        }
        for path in ["https://pigeon.karstenpalmer.com/sender-icons/a.png", "//evil.test/sender-icons/a.png",
                     "/sender-icons/A.png", "/sender-icons/a.PNG", "/sender-icons/a.svg",
                     "/sender-icons/a/b.png", "/sender-icons/\(String(repeating: "a", count: 65)).png",
                     "/api/sender-icon/12345678-1234-ABCD-9876-1234567890ab",
                     "/api/sender-icon/{12345678-1234-abcd-9876-1234567890ab}"] {
            #expect(!MailClient.isValidSenderIconPath(path))
        }
    }

    @Test
    func decodesTheServerThreadTag() throws {
        let json = #"{"Thread":{"key":{"account":"mailbox-1","id":"thread-9"},"facts":{"subject":"A note","unread":true},"participants":"Ada"}}"#
        let row = try JSONDecoder().decode(ViewRow.self, from: Data(json.utf8))
        #expect(row.id == "mailbox-1\u{1f}thread-9")
    }

    @Test @MainActor
    func keepsOnlyTheSessionCookiePair() throws {
        let endpoint = try ServerEndpoint(ServerEndpoint.defaultOrigin)
        let response = try #require(HTTPURLResponse(
            url: endpoint.url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Set-Cookie": "crypt_session=opaque-value; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000"]
        ))
        #expect(MailClient.sessionCookie(from: response, for: endpoint.url) == "crypt_session=opaque-value")
    }

    @Test @MainActor
    func rejectsUnrelatedOrInsecureCookies() throws {
        let url = try ServerEndpoint(ServerEndpoint.defaultOrigin).url
        for header in ["other=value; Secure; HttpOnly", "crypt_session=value; Path=/"] {
            let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                                       headerFields: ["Set-Cookie": header]))
            #expect(MailClient.sessionCookie(from: response, for: url) == nil)
        }
    }
}
