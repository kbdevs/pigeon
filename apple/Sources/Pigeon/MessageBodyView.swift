import SwiftUI
import libxml2

struct MessageBodyView: View {
    let html: String?
    let plain: String
    @State private var rendered: MailBody?
    @State private var formatted: MailHTML?
    @AppStorage("loadMailImages") private var autoLoadImages = true
    @State private var allowImages = false
    private var loadImages: Bool { autoLoadImages || allowImages }
    @State private var failed = false
    @State private var height: CGFloat = 1

    var body: some View {
        Group {
            if let formatted, !failed {
                VStack(alignment: .leading, spacing: 10) {
                    if formatted.hasRemoteImages && !loadImages {
                        Button("Load images", systemImage: "photo") { allowImages = true }
                            .font(.pigeon(.subheadline))
                            .accessibilityHint("The sender may see that you opened this message.")
                    }
                    HTMLMessageView(message: formatted, height: $height, failed: $failed)
                        .id(formatted.loadImages)
                        .frame(height: height)
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .overlay { if height == 1 { ProgressView() } }
                }
            } else if let rendered {
                if rendered.text.characters.isEmpty {
                    Text("No readable text in this message.").foregroundStyle(.secondary)
                } else {
                    Text(rendered.text)
                        .textSelection(.enabled)
                        .tint(.white)
                        .environment(\.openURL, OpenURLAction { link in
                            guard let url = rendered.destination(for: link) else { return .discarded }
                            return .systemAction(url)
                        })
                }
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .font(.pigeon(.body))
        .lineSpacing(5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .task(id: [loadImages, failed]) {
            if let html, !failed, let message = await MailHTML.parse(html, loadImages: loadImages) {
                guard !Task.isCancelled else { return }
                formatted = message
            } else {
                let result = await MailBody.render(html: html, plain: plain)
                guard !Task.isCancelled else { return }
                rendered = result
            }
        }
    }
}

// Native text for simple mail and for messages WebKit cannot display.
struct MailBody {
    private(set) var text = AttributedString()
    private var links: [URL] = []
    private var lineBreaks = 0
    private var space = false

    static func render(html: String?, plain: String) async -> MailBody {
        var result = MailBody()
        if let html, !html.isEmpty { result.readHTML(html) }
        if result.text.characters.isEmpty, !Task.isCancelled {
            let source = plain.replacingOccurrences(of: "\r\n", with: "\n")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            result.appendLinks(in: source, style: AttributeContainer())
        }
        return result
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
            visit(current, style: style, pre: pre || tag == "pre", number: tag == "ol" ? ordinal : nil)
            child = current.pointee.next
        }
        if tag == "td" || tag == "th" { space = true }
        lineBreaks = max(lineBreaks, spacing)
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
