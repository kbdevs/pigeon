import Foundation

struct ServerInfo: Decodable {
    let version: String?
    let protocolVersion: Int?
    let local: Bool?

    enum CodingKeys: String, CodingKey {
        case version
        case protocolVersion = "protocol"
        case local
    }
}

struct CountPair: Decodable {
    let total: Int?
    let unread: Int?
}

struct AccountRights: Decodable {
    let canDraft: Bool?
    let canSend: Bool?

    enum CodingKeys: String, CodingKey {
        case canDraft = "can_draft"
        case canSend = "can_send"
    }
}

struct AccountInfo: Decodable {
    let id: String?
    let name: String?
    let address: String?
    let kind: String?
}

struct AccountEntry: Decodable, Identifiable {
    let info: AccountInfo?
    let rights: AccountRights?
    let trouble: String?

    var id: String { info?.id ?? info?.address ?? UUID().uuidString }
    var title: String { info?.name?.nonEmpty ?? info?.address?.nonEmpty ?? "Account" }
    var address: String { info?.address ?? "" }
    var canDraft: Bool { rights?.canDraft ?? false }
}

struct MailboxEntry: Decodable, Identifiable {
    let account: String?
    let id: String
    let name: String?
    let role: String?
    let count: CountPair?
    let leaf: String?
    let depth: Int?
    let hidden: Bool?

    var title: String { leaf?.nonEmpty ?? name?.nonEmpty ?? id }
    var isHidden: Bool { hidden ?? false }
}

struct DirectoryData: Decodable {
    let revision: Int?
    let accounts: [AccountEntry]?
    let boxes: [MailboxEntry]?
    let unified: [MailboxEntry]?
    let inbox: CountPair?
    let starred: CountPair?
    let keepDraftCopy: Bool?

    enum CodingKeys: String, CodingKey {
        case revision
        case accounts
        case boxes
        case unified
        case inbox
        case starred
        case keepDraftCopy = "keep_draft_copy"
    }
}

struct ViewClock: Decodable {
    let nowMS: Double?
    let hour12: Bool?

    enum CodingKeys: String, CodingKey {
        case nowMS = "now_ms"
        case hour12 = "hour12"
    }
}

struct MailKey: Codable, Hashable, Sendable {
    let account: String
    let id: String
}

struct ThreadFacts: Decodable {
    let subject: String?
    let date: Double?
    let unread: Bool?
    let starred: Bool?
    let attachment: Bool?
    let messages: Int?
    let sender: String?
    let senderAddress: String?
    let preview: String?

    enum CodingKeys: String, CodingKey {
        case subject
        case date
        case unread
        case starred
        case attachment
        case messages
        case sender
        case senderAddress = "sender_address"
        case preview
    }
}

struct ThreadRow: Decodable, Identifiable {
    let key: MailKey
    let facts: ThreadFacts?
    let participants: String?

    var id: String { "\(key.account)\u{1f}\(key.id)" }
    var title: String { facts?.subject?.nonEmpty ?? "(No subject)" }
    var sender: String {
        participants?.nonEmpty ?? facts?.sender?.nonEmpty ?? facts?.senderAddress?.nonEmpty ?? "Unknown sender"
    }
}

enum ViewRow: Decodable, Identifiable {
    case heading(String, String)
    case thread(ThreadRow)

    enum CodingKeys: String, CodingKey {
        case heading = "Heading"
        case thread = "Thread"
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if container.contains(.thread) {
            self = .thread(try container.decode(ThreadRow.self, forKey: .thread))
        } else {
            let heading = try container.decode(Heading.self, forKey: .heading)
            self = .heading(heading.key, heading.label)
        }
    }

    var id: String {
        switch self {
        case let .heading(key, _): "heading:\(key)"
        case let .thread(thread): thread.id
        }
    }
}

private struct Heading: Decodable {
    let key: String
    let label: String
}

struct ViewData: Decodable {
    var rows: [ViewRow]?
    var next: String?
    let revision: Int?
    let count: CountPair?
    let tabs: [ViewTab]?
    let activeTab: String?
    let title: String?
    let clock: ViewClock?

    enum CodingKeys: String, CodingKey {
        case rows
        case next
        case revision
        case count
        case tabs
        case activeTab = "active_tab"
        case title
        case clock
    }
}

struct ViewTab: Decodable, Identifiable {
    let id: String
    let name: String
    let unread: Int?
}

struct MailAddress: Decodable {
    let name: String?
    let address: String?

    var displayName: String {
        let name = name?.nonEmpty
        let address = address?.nonEmpty
        if let name, let address, name.localizedCaseInsensitiveCompare(address) != .orderedSame {
            return "\(name) <\(address)>"
        }
        return address ?? name ?? "Unknown sender"
    }
}

struct ReaderMessageHeader: Decodable {
    let id: String?
    let date: Double?
    let from: MailAddress?
    let to: [MailAddress]?
    let cc: [MailAddress]?
    let text: String?
    let preview: String?
    let unread: Bool?
    let starred: Bool?
}

struct ReaderMessage: Decodable, Identifiable {
    let header: ReaderMessageHeader?
    let text: String?
    let content: String?

    var id: String { header?.id ?? UUID().uuidString }
}

struct ReaderPage: Decodable {
    let key: MailKey?
    let title: String?
    let revision: Int?
    let messages: [ReaderMessage]?
}

struct ReaderWithBodies: Decodable {
    let page: ReaderPage?
}

struct DraftFields: Decodable {
    let to: [String]?
    let cc: [String]?
    let bcc: [String]?
    let subject: String?
    let body: String?
}

struct DraftData: Decodable {
    let quote: String?
    let from: String?
    let id: String
    let account: String
    let revision: Int
    let mode: String?
    let fields: DraftFields?
    let attachments: [DraftAttachment]?
}

struct DraftAttachment: Decodable {
    let id: String
    let name: String?
    let size: Int?
}

struct DraftRow: Decodable, Identifiable {
    let account: String
    let id: String
    let revision: Int
    let to: [String]?
    let subject: String?
    let preview: String?
    let date: Double?

    var title: String { subject?.nonEmpty ?? "(No subject)" }
    var recipients: String { to?.joined(separator: ", ").nonEmpty ?? "Draft" }
}

struct Submission: Decodable {
    let id: Int?
    let account: String?
    let state: String?
}

struct SubmissionResponse: Decodable {
    let submission: Submission?

    enum CodingKeys: String, CodingKey { case submission = "Submission" }
}

struct DirectoryResponse: Decodable {
    let directory: DirectoryData?

    enum CodingKeys: String, CodingKey { case directory = "Directory" }
}

struct ViewResponse: Decodable {
    let view: ViewData?

    enum CodingKeys: String, CodingKey { case view = "View" }
}

struct DraftRowsResponse: Decodable {
    let rows: [DraftRow]?

    enum CodingKeys: String, CodingKey { case rows = "DraftRows" }
}

struct ReaderResponse: Decodable {
    let reader: ReaderWithBodies?

    enum CodingKeys: String, CodingKey { case reader = "ReaderWithBodies" }
}

struct DraftResponse: Decodable {
    let draft: DraftData?

    enum CodingKeys: String, CodingKey { case draft = "Draft" }
}

struct SavedCopyResponse: Decodable {
    let draft: DraftData?

    enum CodingKeys: String, CodingKey { case draft }
}

struct SaveDraftResponse: Decodable {
    let draft: DraftData?
    let savedCopy: SavedCopyResponse?

    enum CodingKeys: String, CodingKey {
        case draft = "Draft"
        case savedCopy = "SavedCopy"
    }
}

extension String {
    var nonEmpty: String? {
        let value = trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}

enum RecipientList {
    static func parse(_ input: String) -> [String] {
        input
            .components(separatedBy: CharacterSet(charactersIn: ",;\n"))
            .compactMap(\.nonEmpty)
    }
}
