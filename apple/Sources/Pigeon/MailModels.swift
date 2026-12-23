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
    let identities: [DraftIdentity]?
    let rights: AccountRights?
    let trouble: String?
    var inInbox: Bool?
    let provider: String?
    /// The trouble goes away with a new app password, or by connecting Outlook again.
    let needsSignIn: Bool?

    enum CodingKeys: String, CodingKey {
        case info, identities, rights, trouble, provider
        case inInbox = "in_inbox"
        case needsSignIn = "needs_sign_in"
    }

    /// Where this account can get a new app password. Outlook has none.
    var passwordProvider: MailProvider? { provider.flatMap(MailProvider.init(rawValue:)) }

    var id: String { info?.id ?? info?.address ?? UUID().uuidString }
    var title: String { info?.name?.nonEmpty ?? info?.address?.nonEmpty ?? "Account" }
    var address: String { info?.address ?? "" }
    var canDraft: Bool { rights?.canDraft ?? false }

    /// Short enough to sit beside a preview: “team@ecogpt”, or only the name of a personal address.
    var label: String { Self.label(for: address).nonEmpty ?? title }

    static func label(for address: String) -> String {
        let parts = address.split(separator: "@", maxSplits: 1).map(String.init)
        guard parts.count == 2 else { return address }
        if MailboxGroup.personalDomains.contains(parts[1].lowercased()) { return parts[0] }
        let host = parts[1].split(separator: ".").map(String.init)
        guard host.count > 1 else { return address }
        let shared = host.count > 2 && ["co", "com", "org", "net", "ac", "gov", "edu"].contains(host[host.count - 2])
        return parts[0] + "@" + host[host.count - (shared ? 3 : 2)]
    }
}

// A place to go to in Settings
extension AccountEntry: Hashable {
    static func == (a: AccountEntry, b: AccountEntry) -> Bool { a.info?.id == b.info?.id }
    func hash(into hasher: inout Hasher) { hasher.combine(info?.id) }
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
    var accounts: [AccountEntry]?
    let boxes: [MailboxEntry]?
    let unified: [MailboxEntry]?
    let inbox: CountPair?
    let starred: CountPair?
    let keepDraftCopy: Bool?
    /// What people read next to the address on everything the owner sends
    var name: String?

    enum CodingKeys: String, CodingKey {
        case revision
        case name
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
    var unread: Bool?
    var starred: Bool?
    let attachment: Bool?
    let messages: Int?
    var category: String?
    let sender: String?
    let senderAddress: String?
    let senderIcon: String?
    let preview: String?

    enum CodingKeys: String, CodingKey {
        case subject
        case date
        case unread
        case starred
        case attachment
        case messages
        case category, sender
        case senderAddress = "sender_address"
        case senderIcon = "sender_icon"
        case preview
    }
}

/// What the server found in a sign-in email.
struct SignInMail: Decodable {
    let code: String?
}

struct ThreadRow: Decodable, Identifiable {
    let key: MailKey
    var facts: ThreadFacts?
    let participants: String?
    let signin: SignInMail?

    var id: String { "\(key.account)\u{1f}\(key.id)" }
    var title: String { facts?.subject?.nonEmpty ?? "(No subject)" }
    var sender: String {
        participants?.nonEmpty ?? facts?.sender?.nonEmpty ?? facts?.senderAddress?.nonEmpty ?? "Unknown sender"
    }
    var code: String? { signin?.code?.nonEmpty }

    /// Codes stop working within minutes, so the list only offers one while it is new.
    func freshCode(now: Date) -> String? {
        now.timeIntervalSince1970 - (facts?.date ?? 0) / 1000 < 3600 ? code : nil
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
    var tabs: [ViewTab]?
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
    var unread: Int?
}

struct MailAddress: Decodable, Hashable {
    let name: String?
    let address: String?

    var title: String { name?.nonEmpty ?? address?.nonEmpty ?? "Unknown sender" }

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
    let senderIcon: String?
    let to: [MailAddress]?
    let cc: [MailAddress]?
    let text: String?
    let preview: String?
    let unread: Bool?
    let starred: Bool?
    let clipped: Bool?
    let attachments: [ReaderAttachment]?

    enum CodingKeys: String, CodingKey {
        case id, date, from, to, cc, text, preview, unread, starred, clipped, attachments
        case senderIcon = "sender_icon"
    }
}

struct ReaderAttachment: Decodable, Identifiable {
    let id: String
    let name: String?
    let size: Int64?
    let inline: Bool?
    let downloadable: Bool?
}

struct ReaderMessage: Decodable, Identifiable {
    let header: ReaderMessageHeader?
    let text: String?
    let content: String?
    let signin: SignInMail?

    private enum CodingKeys: CodingKey { case header, text, content, signin }
    private let fallbackID = UUID().uuidString
    var id: String { header?.id ?? fallbackID }
    var code: String? { signin?.code?.nonEmpty }
}

struct ReaderPage: Decodable {
    let key: MailKey?
    let title: String?
    let revision: Int?
    let messages: [ReaderMessage]?
}

struct ReaderWithBodies: Decodable {
    let page: ReaderPage?
    var bodies: [String: RichBody] = [:]
}

struct RichBody: Decodable {
    let html: String
}

extension ReaderWithBodies {
    private enum CodingKeys: CodingKey { case page, bodies }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        page = try container.decodeIfPresent(ReaderPage.self, forKey: .page)
        // Each entry is [message ID, rich body or null]. Keep the plain text if one fails.
        guard var entries = try? container.nestedUnkeyedContainer(forKey: .bodies) else { return }
        while !entries.isAtEnd {
            let entry = try entries.superDecoder()
            guard var pair = try? entry.unkeyedContainer(),
                  let id = try? pair.decode(String.self),
                  let body = try? pair.decode(RichBody.self) else { continue }
            bodies[id] = body
        }
    }
}

struct DraftIdentity: Decodable {
    let address: String
    let verified: Bool
}

struct DraftFields: Decodable {
    let to: [String]?
    let cc: [String]?
    let bcc: [String]?
    let subject: String?
    let body: String?
    let trackOpens: Bool?

    enum CodingKeys: String, CodingKey {
        case to, cc, bcc, subject, body
        case trackOpens = "track_opens"
    }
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
    /// Names of files that are too large to forward
    var leftOut: [String]?

    enum CodingKeys: String, CodingKey {
        case quote, from, id, account, revision, mode, fields, attachments
        case leftOut = "left_out"
    }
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

/// The filters mail can be filed under. All Mail holds everything, so nothing moves there.
enum MailCategory {
    static let all = ["Primary", "Transactions", "Updates", "Promotions"]
}

struct WrittenDraftResponse: Decodable {
    let draft: WrittenDraft

    enum CodingKeys: String, CodingKey { case draft = "WrittenDraft" }
}

/// One thing the sorter learned after mail was moved by hand. Nil when there was nothing left to learn.
struct LearnedResponse: Decodable {
    struct Lesson: Decodable { let note: String }
    let lesson: Lesson?

    enum CodingKeys: String, CodingKey { case lesson = "Learned" }
}

/// What the sorter goes by, and the moves it learned from.
struct SortingRules: Decodable {
    struct Category: Decodable, Identifiable {
        let name, text: String
        var id: String { name }
    }
    struct Lesson: Decodable, Identifiable {
        let id: String
        let at: Double
        let from: String?
        let to, subject: String
        let note: String?
        let waiting: Bool
    }
    let categories: [Category]
    let rules: [String]
    let lessons: [Lesson]
    let undo, changed: Bool
}

struct SortingRulesResponse: Decodable {
    let rules: SortingRules

    enum CodingKeys: String, CodingKey { case rules = "SortingRules" }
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
