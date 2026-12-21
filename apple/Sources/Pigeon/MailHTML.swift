import Foundation
import libxml2

// Only reconstruct presentation markup. Keep link destinations outside WebKit.
struct MailHTML {
    let loadImages: Bool
    private(set) var markup = ""
    private(set) var links: [URL] = []
    private(set) var hasRemoteImages = false
    private(set) var hasEarlier = false
    private var folds = false
    private var foldRest = false
    private var hasContent = false
    private var hasLayout = false

    static func parse(_ html: String, loadImages: Bool = false, foldReplies: Bool = false) async -> MailHTML? {
        guard !html.isEmpty, let length = Int32(exactly: html.utf8.count),
              let document = htmlReadMemory(html, length, nil, "UTF-8", MailBody.parserOptions) else { return nil }
        defer { xmlFreeDoc(document) }
        guard let root = xmlDocGetRootElement(document) else { return nil }
        var result = MailHTML(loadImages: loadImages)
        result.folds = foldReplies
        result.visit(root)
        if result.hasRemoteImages && !result.hasContent && !loadImages {
            result.markup = "<body style='padding:16px'>This message contains only remote images.</body>"
        }
        // Simple correspondence stays in the native, Dynamic Type reader.
        return result.hasLayout && (result.hasContent || result.hasRemoteImages) && !Task.isCancelled ? result : nil
    }

    var document: String { document(showEarlier: true) }

    func document(showEarlier: Bool) -> String {
        let images = loadImages ? "data: https:" : "data:"
        return """
        <!doctype html><html><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src \(images); style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <meta name="referrer" content="no-referrer">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>
        html { color-scheme: light; overflow: hidden; -webkit-text-size-adjust: 100%; }
        body { margin: 0; display: flow-root; font: 16px/1.45 -apple-system, sans-serif; overflow-wrap: anywhere; }
        img { max-width: 100% !important; height: auto !important; }
        table { max-width: 100% !important; min-width: 0 !important; }
        pre { white-space: pre-wrap; }
        \(showEarlier ? "" : ".pigeon-earlier { display: none !important; }")
        </style></head>\(markup)</html>
        """
    }

    func destination(for link: URL) -> URL? {
        guard link.scheme == "pigeon-link", let index = Int(link.path), links.indices.contains(index) else { return nil }
        return links[index]
    }

    private static let tags: Set<String> = [
        "body", "div", "span", "p", "br", "hr", "center", "header", "footer", "main", "section",
        "article", "aside", "address", "blockquote", "q", "cite", "abbr", "pre", "code", "kbd",
        "h1", "h2", "h3", "h4", "h5", "h6", "a", "img", "figure", "figcaption", "font",
        "strong", "b", "em", "i", "u", "s", "strike", "del", "ins", "sup", "sub", "small",
        "big", "mark", "ol", "ul", "li", "dl", "dt", "dd", "wbr", "bdi", "bdo",
        "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "colgroup", "col"
    ]
    private static let attributes: Set<String> = [
        "style", "class", "id", "lang", "dir", "title", "alt", "role", "aria-label", "align", "valign",
        "color", "bgcolor", "face", "size", "width", "height", "border", "cellpadding", "cellspacing",
        "colspan", "rowspan", "start", "scope"
    ]
    private static let omit: Set<String> = [
        "script", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "link", "meta",
        "base", "title", "form", "input", "button", "select", "textarea", "option", "svg", "math",
        "template", "audio", "video", "source", "canvas", "map", "area"
    ]

    private mutating func visit(_ node: xmlNodePtr) {
        guard !Task.isCancelled else { return }
        if node.pointee.type == XML_TEXT_NODE, let content = node.pointee.content {
            let value = String(cString: content)
            if !hasContent && value.contains(where: { !$0.isWhitespace }) { hasContent = true }
            markup += Self.escape(value)
            return
        }
        guard node.pointee.type == XML_ELEMENT_NODE else { return }
        let tag = String(cString: node.pointee.name)
        guard !Self.omit.contains(tag), xmlHasProp(node, "hidden") == nil else { return }
        if tag == "style" {
            // WebKit treats a style element as raw text. Never allow markup to close it.
            if let text = node.pointee.children?.pointee.content {
                markup += "<style>" + String(cString: text).replacingOccurrences(of: "<", with: "\\3c ") + "</style>"
            }
            return
        }

        func attribute(_ name: String) -> String? {
            guard let text = xmlHasProp(node, name)?.pointee.children, text.pointee.type == XML_TEXT_NODE,
                  text.pointee.next == nil, let value = text.pointee.content else { return nil }
            return String(cString: value).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let style = attribute("style") ?? ""
        guard !style.contains(/(?i)display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\s*(?:;|$)/) else { return }
        if folds, hasContent, let mark = QuoteMark(tag: tag, attribute: attribute),
           !QuoteMark.isForward(MailBody.opening(of: node)) {
            fold { $0.visit(node) }
            if mark == .starts { foldRest = true }
            return
        }
        let allowed = Self.tags.contains(tag)
        if allowed {
            var extra = ""
            if tag == "img" {
                let src = attribute("src") ?? ""
                if src.hasPrefix("data:image/"),
                   src.wholeMatch(of: /(?i)data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+\/=\s]+/) != nil {
                    extra = " src=\"\(Self.escape(src))\""
                } else if let url = MailBody.webURL(src.hasPrefix("//") ? "https:" + src : src),
                          url.scheme?.lowercased() == "https" {
                    let tiny = [attribute("width"), attribute("height")].compactMap { $0 }.contains {
                        $0.contains(/^(?:0|1|2)(?:\.0+)?(?:px)?$/)
                    }
                    guard !tiny, !style.contains(/(?i)(?:width|height)\s*:\s*[012](?:\.0+)?px/),
                          !url.path.contains(/(?i)\/(?:open|track|pixel|beacon)(?:[.\/]|$)/) else { return }
                    hasRemoteImages = true
                    if loadImages { extra = " src=\"\(Self.escape(url.absoluteString))\"" }
                }
                if extra.isEmpty {
                    if let alt = attribute("alt"), !alt.isEmpty {
                        markup += Self.escape(alt)
                        hasContent = true
                    }
                    hasLayout = hasLayout || hasRemoteImages
                    return
                }
                hasContent = true
                hasLayout = true
            } else if tag == "a", let href = attribute("href"), let url = MailBody.webURL(href) {
                extra = " href=\"pigeon-link:\(links.count)\""
                links.append(url)
            }
            // Outlook and Gmail put font styles on ordinary letters. Only use
            // WebKit for messages that need a designed layout or real images.
            if tag == "table" || tag == "center" || style.contains(/(?i)(?:^|;)\s*(?:background-image|max-width|display\s*:\s*(?:flex|grid))\b/) ||
                (tag == "a" && style.contains(/(?i)background|border-radius/)) {
                hasLayout = true
            }
            markup += "<" + tag + extra
            var property = node.pointee.properties
            while let item = property {
                let name = String(cString: item.pointee.name)
                if Self.attributes.contains(name), let value = attribute(name) {
                    markup += " \(name)=\"\(Self.escape(value))\""
                }
                property = item.pointee.next
            }
            markup += ">"
            if ["br", "hr", "img", "wbr", "col"].contains(tag) { return }
        }
        var child = node.pointee.children
        while let current = child {
            if foldRest && folds { fold { $0.visit(current) } } else { visit(current) }
            child = current.pointee.next
        }
        if allowed { markup += "</" + tag + ">" }
    }

    private mutating func fold(_ write: (inout MailHTML) -> Void) {
        hasEarlier = true
        folds = false
        markup += "<div class=\"pigeon-earlier\">"
        write(&self)
        markup += "</div>"
        folds = true
    }

    private static func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }
}
