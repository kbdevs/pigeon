import Foundation

struct AttachmentRequest {
    let key: MailKey
    let message: String
    let part: ReaderAttachment
}

extension ReaderAttachment {
    static let byteLimit: Int64 = 1_048_576

    var unavailableReason: String? {
        if let size, size > Self.byteLimit {
            return "This file exceeds 1 MiB. Save it with your mail provider."
        }
        guard downloadable == true, inline != true, id.nonEmpty != nil, let size, size >= 0 else {
            return "Open this message with your mail provider to save the file."
        }
        return nil
    }
}

struct AttachmentFile {
    let name: String
    let data: Data

    static func filename(_ value: String?) -> String {
        let leaf = value?.components(separatedBy: CharacterSet(charactersIn: "/\\")).last ?? ""
        let unsafe = CharacterSet.controlCharacters.union(.newlines).union(CharacterSet(charactersIn: ":"))
        let name = leaf.components(separatedBy: unsafe).joined(separator: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        return name.isEmpty || name.utf8.count > 255 ? "Attachment" : name
    }
}

struct AttachmentResponse: Decodable {
    private struct Payload: Decodable {
        let name: String?
        let bytes: Int64
        let data: String
    }
    private let payload: Payload
    private enum CodingKeys: String, CodingKey { case payload = "Attachment" }

    func file(for part: ReaderAttachment) throws -> AttachmentFile {
        guard (0...ReaderAttachment.byteLimit).contains(payload.bytes), payload.bytes == part.size,
              payload.data.utf8.count == (payload.bytes + 2) / 3 * 4,
              let data = Data(base64Encoded: payload.data), data.count == payload.bytes else {
            throw MailClientError.invalidResponse
        }
        return AttachmentFile(name: AttachmentFile.filename(payload.name?.nonEmpty ?? part.name), data: data)
    }
}
