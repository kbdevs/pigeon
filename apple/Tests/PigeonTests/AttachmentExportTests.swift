import Foundation
import Testing
@testable import Pigeon

struct AttachmentExportTests {
    @Test
    func aNameNeverLeavesItsFolder() throws {
        #expect(AttachmentFile.filename("../folder\\..n:ote\u{202E}.txt") == "n_ote_.txt")
        #expect(AttachmentFile.filename("../..") == "Attachment")
        #expect(AttachmentFile.filename(nil) == "Attachment")
        let (first, second) = (try AttachmentFile.place(for: "../a.pdf"), try AttachmentFile.place(for: "a.pdf"))
        defer { for file in [first, second] { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) } }
        #expect(first.lastPathComponent == "a.pdf" && first != second)
    }

    @Test
    func anySizeCanBeOpened() {
        func allowed(_ size: Int64?, _ downloadable: Bool?) -> Bool {
            ReaderAttachment(id: "0", name: nil, size: size, inline: false, downloadable: downloadable).unavailableReason == nil
        }
        #expect(allowed(0, true) && allowed(25_000_000, true))
        #expect(!allowed(-1, true) && !allowed(nil, true) && !allowed(2, false) && !allowed(2, nil))
    }

    @Test
    func aRefusalSaysWhy() {
        func words(_ status: Int, _ body: String) -> String? { MailClient.refusal(status: status, body: Data(body.utf8)).errorDescription }
        #expect(words(409, #"{"fault":{"reason":"The app password stopped working."}}"#) == "The app password stopped working.")
        #expect(words(429, #"{"error":"Try again in a minute"}"#) == "Try again in a minute")
        #expect(words(500, "") == "The server returned HTTP 500.")
        #expect(words(401, "{}") == MailClientError.unauthorized.errorDescription)
    }

    @Test
    func aFileArrivesOnTheDisk() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FileServer.self]
        let session = URLSession(configuration: configuration)
        func load(_ path: String) async throws -> (data: Data, heard: Int64) {
            let file = try AttachmentFile.place(for: "film.mov"), heard = Heard()
            defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
            try await FileDownload(to: file) { heard.bytes = $0 }.run(URLRequest(url: URL(string: "https://pigeon.example" + path)!), in: session)
            return (try Data(contentsOf: file), heard.bytes)
        }
        let (data, heard) = try await load("/file")
        #expect(data == FileServer.film && heard == Int64(FileServer.film.count))
        await #expect(throws: MailClientError.self) { try await load("/refused") }
        await #expect(throws: URLError.self) { try await load("/broken") }
        let slow = Task { try await load("/slow") }
        try await Task.sleep(for: .milliseconds(100))
        slow.cancel()
        await #expect(throws: CancellationError.self) { try await slow.value }
    }
}

private final class Heard: @unchecked Sendable { var bytes: Int64 = 0 }

/// Hands over a file in pieces, refuses it, or breaks off in the middle.
private final class FileServer: URLProtocol, @unchecked Sendable {
    static let film = Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0 / 7) })
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let path = request.url!.path, refused = path == "/refused"
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: refused ? 409 : 200, httpVersion: nil,
            headerFields: ["Content-Type": refused ? "application/json" : "application/octet-stream"])!, cacheStoragePolicy: .notAllowed)
        if path == "/slow" { return }
        if refused { client?.urlProtocol(self, didLoad: Data(#"{"fault":{"reason":"Gone"}}"#.utf8)) }
        else { for start in stride(from: 0, to: Self.film.count, by: 700_000) { client?.urlProtocol(self, didLoad: Self.film[start..<min(start + 700_000, Self.film.count)]) } }
        if path == "/broken" { client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost)) } else { client?.urlProtocolDidFinishLoading(self) }
    }
}
