import Foundation

struct AttachmentRequest {
    let key: MailKey
    let part: ReaderAttachment
}

extension ReaderAttachment {
    var unavailableReason: String? {
        guard downloadable == true, inline != true, id.nonEmpty != nil, let size, size >= 0 else {
            return "Open this message with your mail provider to save the file."
        }
        return nil
    }
}

enum AttachmentFile {
    static func filename(_ value: String?) -> String {
        let leaf = value?.components(separatedBy: CharacterSet(charactersIn: "/\\")).last ?? ""
        let unsafe = CharacterSet.controlCharacters.union(.newlines).union(CharacterSet(charactersIn: ":"))
        let name = leaf.components(separatedBy: unsafe).joined(separator: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        return name.isEmpty || name.utf8.count > 255 ? "Attachment" : name
    }

    /// A folder of its own for each file, so two with the same name never meet. Whoever opens the file removes the folder afterwards.
    static func place(for name: String?) throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder.appending(path: filename(name))
    }
}

/// Writes a file to the disk while it arrives, so its size never matters. The file is encrypted, and readable only while the phone is unlocked.
final class FileDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    // URLSession calls one method at a time.
    private let handle: FileHandle
    private let progress: @Sendable (Int64) -> Void
    private var received: Int64 = 0
    private var refusal: (status: Int, body: Data)?
    private var problem: Error?
    private var done: CheckedContinuation<Void, Error>?

    init(to file: URL, progress: @escaping @Sendable (Int64) -> Void) throws {
        guard FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.protectionKey: FileProtectionType.completeUnlessOpen]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        handle = try FileHandle(forWritingTo: file)
        self.progress = progress
    }

    func run(_ request: URLRequest, in session: URLSession) async throws {
        let task = session.dataTask(with: request)
        task.delegate = self
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                done = continuation
                task.resume()
            }
        } onCancel: { task.cancel() }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse) async -> URLSession.ResponseDisposition {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        // A file comes as bytes. JSON says why there is none.
        if status != 200 || response.mimeType == "application/json" { refusal = (status, Data()) }
        return .allow
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if refusal != nil { return refusal!.body.append(data.prefix(65536)) }
        do {
            try handle.write(contentsOf: data)
            received += Int64(data.count)
            progress(received)
        } catch {
            problem = error
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        try? handle.close()
        if let refusal { done?.resume(throwing: MailClient.refusal(status: refusal.status, body: refusal.body)) }
        else if let failure = problem ?? error { done?.resume(throwing: (failure as? URLError)?.code == .cancelled ? CancellationError() : failure) }
        else { done?.resume() }
        done = nil
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }
}
