import Foundation

struct CategoryHistoryStatus: Decodable {
    enum State: String, Decodable {
        case idle, estimated, running, completed, cancelled
    }

    let state: State
    let id: String
    let since: String
    let total: Int
    let done: Int
    let failed: Int
    let estimatedUSD: Double
    let unavailable: Int
}

extension CategoryHistoryStatus {
    static var dayFormatter: DateFormatter {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .current
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }

    static func day(_ date: Date) -> String { dayFormatter.string(from: date) }

    static func cost(_ value: Double) -> String {
        if value == 0 { return "$0.00" }
        if value < 0.0001 { return "< $0.0001" }
        return String(format: value < 0.01 ? "$%.4f" : "$%.2f", value)
    }
}

enum MailboxGroup: String, CaseIterable {
    case personal = "Personal", work = "Work", school = "School"

    static func suggested(for address: String) -> Self {
        let parts = address.lowercased().split(separator: "@")
        guard parts.count == 2 else { return .personal }
        let domain = parts[1]
        if domain.hasSuffix(".edu") || domain.contains(".edu.") || domain.contains(".k12.") ||
            (domain.hasSuffix(".org") && parts[0].allSatisfy(\.isNumber)) { return .school }
        return personalDomains.contains(String(domain)) ? .personal : .work
    }

    static let personalDomains: Set<String> = [
        "gmail.com", "googlemail.com", "icloud.com", "me.com", "mac.com", "hotmail.com",
        "outlook.com", "live.com", "yahoo.com", "aol.com", "fastmail.com", "proton.me"
    ]

    /// A group is an inbox of its own: “@group/Work”.
    var scope: String { "@group/" + rawValue }

    init?(scope: String) {
        guard scope.hasPrefix("@group/") else { return nil }
        self.init(rawValue: String(scope.dropFirst("@group/".count)))
    }
}
