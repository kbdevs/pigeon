import SwiftUI
import libxml2

// Native text for simple mail and for messages WebKit cannot display.
struct MailBody {
    private(set) var text = AttributedString()
    /// The conversation under a reply. Empty unless the reader asked to fold it.
    private(set) var earlier = AttributedString()
    private var folds = false
    private var foldRest = false
    private var links: [URL] = []
    private var lineBreaks = 0
    private var space = false

    static func render(html: String?, plain: String, foldReplies: Bool = false) async -> MailBody {
        var result = MailBody()
        result.folds = foldReplies
        if let html, !html.isEmpty { result.readHTML(html) }
        if result.text.characters.isEmpty, !Task.isCancelled {
            let source = plain.replacingOccurrences(of: "\r\n", with: "\n")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let split = foldReplies ? MailText.splitReply(source) : (reply: source, earlier: nil)
            result.appendLinks(in: split.reply, style: AttributeContainer())
            if let earlier = split.earlier {
                result.fold { $0.appendLinks(in: earlier, style: AttributeContainer()) }
            }
        }
        return result
    }

    private mutating func fold(_ write: (inout MailBody) -> Void) {
        let reply = text
        text = earlier
        lineBreaks = text.characters.isEmpty ? 0 : 2
        write(&self)
        earlier = text
        text = reply
        lineBreaks = 2
        space = false
    }

    func destination(for link: URL) -> URL? {
        guard link.scheme == "pigeon-link", let index = Int(link.path), links.indices.contains(index) else { return nil }
        return links[index]
    }

    static func webURL(_ raw: String) -> URL? {
        guard raw.utf8.count <= 8192, !raw.contains("\\"),
              let url = URL(string: raw, encodingInvalidCharacters: false),
              let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
              url.host()?.isEmpty == false, url.user == nil, url.password == nil else { return nil }
        return url
    }

    private mutating func link(_ url: URL, in style: inout AttributeContainer) {
        // Keep real URLs out of automatic system link previews.
        style.link = URL(string: "pigeon-link:\(links.count)")
        style.underlineStyle = .single
        links.append(url)
    }

    private static var urlPattern: Regex<Substring> { /(?i)<?https?:\/\/[^\s<>"]+>?/ }

    static func preview(_ text: String) -> String {
        text.replacing(urlPattern) { match in
            let raw = match.output.trimmingCharacters(in: CharacterSet(charactersIn: "<>"))
            return webURL(raw)?.host() ?? raw
        }
    }

    private mutating func appendLinks(in source: String, style: AttributeContainer) {
        guard style.link == nil, source.contains("://") else {
            text.append(AttributedString(source, attributes: style))
            return
        }
        var cursor = source.startIndex
        for match in source.matches(of: Self.urlPattern) {
            if Task.isCancelled { return }
            let bracketed = match.output.hasPrefix("<") && match.output.hasSuffix(">")
            var raw = bracketed ? match.output.dropFirst().dropLast() : match.output
            if !bracketed {
                while let last = raw.last, ".,;:!?)]".contains(last) { raw = raw.dropLast() }
            }
            guard let url = Self.webURL(String(raw)), let host = url.host() else { continue }
            text.append(AttributedString(source[cursor..<match.range.lowerBound], attributes: style))
            var linked = style
            link(url, in: &linked)
            let path = url.path(percentEncoded: true)
            let label = path.count <= 42 && path != "/" ? host + path : host
            text.append(AttributedString(label, attributes: linked))
            cursor = bracketed ? match.range.upperBound : raw.endIndex
        }
        text.append(AttributedString(source[cursor...], attributes: style))
    }

    static let parserOptions = Int32(HTML_PARSE_NONET.rawValue | HTML_PARSE_NODEFDTD.rawValue | HTML_PARSE_NOERROR.rawValue
        | HTML_PARSE_NOWARNING.rawValue | HTML_PARSE_IGNORE_ENC.rawValue)

    private mutating func readHTML(_ html: String) {
        guard let length = Int32(exactly: html.utf8.count),
              let document = htmlReadMemory(html, length, nil, "UTF-8", Self.parserOptions) else { return }
        defer { xmlFreeDoc(document) }
        if let root = xmlDocGetRootElement(document) {
            visit(root, style: AttributeContainer(), pre: false)
        }
    }

    private mutating func visit(_ node: xmlNodePtr, style: AttributeContainer, pre: Bool, number: Int? = nil) {
        guard !Task.isCancelled else { return }
        if node.pointee.type == XML_TEXT_NODE, let content = node.pointee.content {
            append(String(cString: content), style: style, pre: pre)
            return
        }
        guard node.pointee.type == XML_ELEMENT_NODE else { return }
        let tag = String(cString: node.pointee.name)
        switch tag {
        case "head", "title", "script", "style", "noscript", "iframe", "frame", "frameset",
             "object", "embed", "form", "button", "select", "textarea", "svg", "math", "template",
             "video", "audio", "canvas", "applet", "base", "meta", "link":
            return
        default: break
        }

        func attribute(_ name: String) -> String? {
            guard let value = xmlHasProp(node, name)?.pointee.children, value.pointee.type == XML_TEXT_NODE,
                  value.pointee.next == nil, let content = value.pointee.content else { return nil }
            return String(cString: content)
        }
        if xmlHasProp(node, "hidden") != nil || attribute("aria-hidden") == "true" { return }
        if folds, !text.characters.isEmpty, let mark = QuoteMark(tag: tag, attribute: attribute),
           !QuoteMark.isForward(Self.opening(of: node)) {
            folds = false   // One fold holds everything inside it.
            fold { $0.visit(node, style: style, pre: pre) }
            folds = true
            if mark == .starts { foldRest = true }
            return
        }
        if let css = attribute("style"),
           css.contains(/(?i)display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\s*(?:;|$)/) { return }

        var style = style
        var spacing = 0
        switch tag {
        case "br":
            lineBreaks = min(2, lineBreaks + 1)
            return
        case "img":
            if let alt = attribute("alt")?.nonEmpty, alt.count > 1 {
                append(alt, style: style, pre: false)
                space = true
            }
            return
        case "a":
            if let href = attribute("href")?.nonEmpty, let url = Self.webURL(href) {
                link(url, in: &style)
            }
        case "h1", "h2", "h3", "h4", "h5", "h6":
            style.font = tag == "h1" ? Font.pigeon(.title2, weight: .bold) : Font.pigeon(.title3, weight: .semibold)
            spacing = 2
        case "strong", "b", "th":
            style.inlinePresentationIntent = (style.inlinePresentationIntent ?? []).union(.stronglyEmphasized)
        case "em", "i":
            style.inlinePresentationIntent = (style.inlinePresentationIntent ?? []).union(.emphasized)
        case "u": style.underlineStyle = .single
        case "s", "del", "strike": style.strikethroughStyle = .single
        case "code", "pre":
            style.font = Font.body.monospaced()
            if tag == "pre" { spacing = 2 }
        case "blockquote":
            style.foregroundColor = Color.secondary
            spacing = 2
        case "p", "hr", "section", "ol", "ul": spacing = 2
        case "tr", "div", "li", "dt", "dd", "header", "footer", "article": spacing = 1
        default: break
        }

        lineBreaks = max(lineBreaks, spacing)
        if tag == "li" { append(number.map { "\($0). " } ?? "• ", style: style, pre: false) }
        var child = node.pointee.children
        var ordinal = 0
        while let current = child {
            if tag == "ol", current.pointee.type == XML_ELEMENT_NODE,
               String(cString: current.pointee.name) == "li" { ordinal += 1 }
            if foldRest && folds {
                folds = false
                fold { $0.visit(current, style: style, pre: pre) }
                folds = true
            } else {
                visit(current, style: style, pre: pre || tag == "pre", number: tag == "ol" ? ordinal : nil)
            }
            child = current.pointee.next
        }
        if tag == "td" || tag == "th" { space = true }
        lineBreaks = max(lineBreaks, spacing)
    }

    /// The first words inside a node. Enough to tell a forwarded message from a quoted one.
    static func opening(of node: xmlNodePtr) -> String {
        var text = ""
        func walk(_ node: xmlNodePtr) {
            if node.pointee.type == XML_TEXT_NODE, let content = node.pointee.content { text += String(cString: content) + " " }
            var child = node.pointee.children
            while let current = child, text.count < 400 {
                walk(current)
                child = current.pointee.next
            }
        }
        walk(node)
        return text
    }

    private mutating func append(_ value: String, style: AttributeContainer, pre: Bool) {
        let words = pre ? value : value.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !words.isEmpty else { space = true; return }
        if !text.characters.isEmpty {
            if lineBreaks > 0 {
                text.append(AttributedString(String(repeating: "\n", count: lineBreaks)))
            } else if space || (!pre && value.first?.isWhitespace == true) {
                text.append(AttributedString(" "))
            }
        }
        appendLinks(in: words, style: style)
        lineBreaks = 0
        space = !pre && value.last?.isWhitespace == true
    }
}
