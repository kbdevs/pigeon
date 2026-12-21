import Foundation

/// Providers Pigeon can sign in to with an app password.
enum MailProvider: String, CaseIterable, Identifiable {
    case gmail, icloud, yahoo, fastmail, aol, zoho

    var id: String { rawValue }

    var name: String {
        switch self {
        case .gmail: "Google"
        case .icloud: "iCloud"
        case .yahoo: "Yahoo"
        case .fastmail: "Fastmail"
        case .aol: "AOL"
        case .zoho: "Zoho"
        }
    }

    var passwordHelp: URL {
        switch self {
        case .gmail: URL(string: "https://myaccount.google.com/apppasswords")!
        case .icloud: URL(string: "https://account.apple.com/account/manage")!
        case .yahoo: URL(string: "https://help.yahoo.com/kb/SLN15241.html")!
        case .fastmail: URL(string: "https://www.fastmail.help/hc/en-us/articles/360058752854-App-passwords")!
        case .aol: URL(string: "https://help.aol.com/articles/Create-and-manage-app-password")!
        case .zoho: URL(string: "https://help.zoho.com/portal/en/kb/accounts/manage-your-zoho-account/security/articles/app-passwords")!
        }
    }

    init?(address: String) {
        guard let domain = address.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "@").last?.lowercased() else { return nil }
        func belongs(_ names: String...) -> Bool { names.contains { domain == $0 || domain.hasSuffix("." + $0) } }
        if belongs("gmail.com", "googlemail.com") { self = .gmail }
        else if belongs("icloud.com", "me.com", "mac.com") { self = .icloud }
        else if belongs("yahoo.com") { self = .yahoo }
        else if belongs("fastmail.com") { self = .fastmail }
        else if belongs("aol.com", "aim.com") { self = .aol }
        else if belongs("zoho.com") { self = .zoho }
        else { return nil }
    }
}
