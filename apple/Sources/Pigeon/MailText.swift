import Foundation

/// Turns what a mail server stores into what a person wants to read.
enum MailText {
    // Newsletters pad the preview with characters nobody can see.
    private static let invisible = CharacterSet(charactersIn: "\u{34F}\u{AD}\u{180E}\u{200B}\u{200C}\u{200E}\u{200F}\u{2060}\u{FEFF}\u{2007}")
        .union(CharacterSet(charactersIn: "\u{202A}"..."\u{202E}"))

    /// The first words of a message, without tracking links, image names or the reply underneath.
    static func preview(_ raw: String, subject: String = "") -> String {
        var text = String(String.UnicodeScalarView(raw.unicodeScalars.filter { !invisible.contains($0) }))
        // The server cuts a preview at a fixed length, so a closing bracket can be missing.
        text = text.replacing(/(?i)\[(?:image|cid|logo)\b[^\]]*(?:\]|$)/, with: " ")
            .replacing(/(?i)<(?:mailto:|https?:\/\/)[^>\s]*(?:>|$)/, with: " ")
            .replacing(/(?i)\(\s*(?:https?:\/\/|www\.)[^\s)]*\s*(?:\)|$)/, with: " ")
        text = MailBody.preview(text)
        text = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            .replacing(/\s+([,.;!?])/) { $0.output.1 }
        if let reply = text.firstMatch(of: /\s(?:On (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? |On [A-Z][a-z]{2} \d{1,2}, \d{4}|-{2,} ?(?:Original Message|Forwarded message)|From: .{3,120}?Sent: )/) {
            text = String(text[..<reply.range.lowerBound])
        }
        if let subject = subject.nonEmpty, text.count > subject.count,
           text.lowercased().hasPrefix(subject.lowercased()) {
            text = String(text.dropFirst(subject.count))
        }
        return text.trimmingCharacters(in: CharacterSet(charactersIn: " |·•-–—:"))
    }

    /// A code in the groups people read it in: “482 913”.
    static func spaced(code: String) -> String {
        guard code.count > 5, code.allSatisfy(\.isNumber) else { return code }
        let half = code.count == 8 ? 4 : 3
        return code.prefix(half) + " " + code.dropFirst(half)
    }

    /// Splits a plain-text reply from the conversation underneath it.
    /// A message that only forwards something has nothing to split.
    static func splitReply(_ text: String) -> (reply: String, earlier: String?) {
        let lines = text.components(separatedBy: "\n")
        for index in lines.indices.dropFirst() where startsEarlierMail(lines, at: index) {
            let reply = lines[..<index].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !reply.isEmpty else { return (text, nil) }
            return (reply, lines[index...].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return (text, nil)
    }

    private static func startsEarlierMail(_ lines: [String], at index: Int) -> Bool {
        let line = lines[index].trimmingCharacters(in: .whitespaces)
        if line.hasPrefix("On ") {
            // Long names wrap the attribution over a second or third line.
            let attribution = lines[index..<min(index + 3, lines.count)].joined(separator: " ")
            if attribution.contains(/^\s*On .{6,240}?\bwrote:/) { return true }
        }
        if line.contains(/(?i)^-{2,}\s*original message\s*-{2,}$/) { return true }
        if line.hasPrefix("From:") {
            let header = lines[index..<min(index + 5, lines.count)]
            return header.contains { $0.contains(/^\s*(?:Sent|Date):/) } && header.contains { $0.contains(/^\s*To:/) }
        }
        // A quote that runs to the end is history. A quote with an answer below it is part of the reply.
        return line.hasPrefix(">") && lines[index...].allSatisfy {
            let rest = $0.trimmingCharacters(in: .whitespaces)
            return rest.isEmpty || rest.hasPrefix(">")
        }
    }
}

/// Where the earlier conversation starts in an HTML message.
enum QuoteMark {
    /// The element holds the quote. Text after it belongs to the reply.
    case wraps
    /// The quote runs from this element to the end of the message.
    case starts

    init?(tag: String, attribute: (String) -> String?) {
        let classes = Set((attribute("class") ?? "").split(separator: " ").map(String.init))
        if !classes.isDisjoint(with: ["gmail_quote", "yahoo_quoted", "protonmail_quote", "zmail_extra"]) {
            self = .wraps
        } else if tag == "blockquote", attribute("type") == "cite" {
            self = .wraps
        } else if let id = attribute("id"),
                  ["appendonsend", "divRplyFwdMsg", "OLK_SRC_BODY_SECTION", "mail-editor-reference-message-container"].contains(id) {
            self = .starts
        } else if tag == "div", let style = attribute("style"),
                  style.contains(/(?i)border-top:\s*solid\s*#(?:E1E1E1|B5C4DF)\s+1\.0pt/) {
            self = .starts   // Outlook for Windows and Mac
        } else {
            return nil
        }
    }

    static func isForward(_ text: String) -> Bool {
        text.prefix(400).contains(/(?i)-{2,}\s*forwarded message|begin forwarded message:/)
    }
}

/// Groups a list by how long ago mail arrived. Today needs no title.
enum InboxSection: Equatable {
    case today, yesterday, week, month(Date)

    init(_ date: Date, now: Date, calendar: Calendar = .current) {
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date),
                                           to: calendar.startOfDay(for: now)).day ?? 0
        switch days {
        case ...0: self = .today
        case 1: self = .yesterday
        case 2...6: self = .week
        default: self = .month(calendar.dateInterval(of: .month, for: date)?.start ?? date)
        }
    }

    func title(now: Date, calendar: Calendar = .current) -> String? {
        switch self {
        case .today: nil
        case .yesterday: "Yesterday"
        case .week: "Last 7 days"
        case let .month(start):
            calendar.isDate(start, equalTo: now, toGranularity: .year)
                ? start.formatted(.dateTime.month(.wide))
                : start.formatted(.dateTime.month(.wide).year())
        }
    }

    /// The section already says the day, so a row only adds what is missing.
    func rowDate(_ date: Date) -> String {
        switch self {
        case .today, .yesterday: date.formatted(date: .omitted, time: .shortened)
        case .week: date.formatted(.dateTime.weekday(.abbreviated))
        case .month: date.formatted(.dateTime.month(.abbreviated).day())
        }
    }
}

/// Splits typed recipients into finished addresses and the one still being typed.
struct RecipientDraft: Equatable {
    var done: [String]
    var typing: String

    init(_ text: String) {
        let separators = CharacterSet(charactersIn: ",;\n")
        guard let cut = text.rangeOfCharacter(from: separators, options: .backwards) else {
            done = []
            typing = text
            return
        }
        done = RecipientList.parse(String(text[..<cut.lowerBound]))
        // Keep a trailing space. A name being typed can have two words.
        typing = String(text[cut.upperBound...].drop(while: \.isWhitespace))
    }

    var text: String { done.map { $0 + ", " }.joined() + typing }

    /// Addresses that arrived with a draft are finished, even without a comma after the last one.
    static func finished(_ text: String) -> String {
        var draft = RecipientDraft(text)
        guard isAddress(draft.typing) else { return text }
        draft.done.append(draft.typing)
        draft.typing = ""
        return draft.text
    }

    /// Enough to send. The server makes the final decision.
    static func isAddress(_ value: String) -> Bool {
        value.contains(/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/)
    }
}
