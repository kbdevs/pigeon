import Foundation

/// Where a link or a change of page leads. The window only ever shows Pigeon itself.
enum Destination: Equatable {
    case here, browser, newMessage, outlook, nowhere

    /// `mainFrame` is false inside an email. `clicked` is a link somebody chose, not something a page did by itself.
    static func of(_ url: URL, mainFrame: Bool, clicked: Bool, home: URL) -> Destination {
        switch url.scheme?.lowercased() {
        case "http", "https":
            if url.scheme == home.scheme, url.host == home.host, url.port == home.port, url.user == nil { return .here }
            if mainFrame, !clicked, url.scheme == "https", url.host == "login.microsoftonline.com" { return .outlook }
            return clicked ? .browser : .nowhere
        case "mailto": return .newMessage
        case "tel", "sms", "facetime": return clicked ? .browser : .nowhere
        // The empty documents that emails are drawn into
        case "about", "blob": return mainFrame ? .nowhere : .here
        default: return .nowhere
        }
    }
}
