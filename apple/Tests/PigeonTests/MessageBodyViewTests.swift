import Foundation
import Testing
@testable import Pigeon

struct MessageBodyViewTests {
    @Test
    func richBodiesFollowMessageIDsAndMissingBodiesKeepPlainText() async throws {
        let json = #"""
        {"ReaderWithBodies":{"page":{"messages":[
          {"header":{"id":"first","text":"Plain"}},
          {"header":{"id":"second","text":"Fallback"}}
        ]},"bodies":[["second",{"html":"<p>One &amp; two</p><p>Three</p>","inline_images":[]}],
          ["first",null],["malformed",{}]]}}
        """#
        let response = try JSONDecoder().decode(ReaderResponse.self, from: Data(json.utf8))
        let reader = try #require(response.reader)
        var output: [String] = []
        for message in reader.page?.messages ?? [] {
            let body = await MailBody.render(html: reader.bodies[message.id]?.html, plain: message.header?.text ?? "")
            output.append(String(body.text.characters))
        }
        #expect(output == ["Plain", "One & two\n\nThree"])
    }

    @Test
    func onlyExplicitWebLinksGetDestinations() async throws {
        let html = #"""
        <head><base href="https://example.test"><style>body {background:url(file:///invalid)}</style></head>
        <script>hidden</script><iframe src="https://example.test">hidden</iframe>
        <img src="https://example.test/pixel"><div style="display:none">hidden</div>
        <a href="jav&#x61;script:alert(1)">A</a><a href="file:///invalid">B</a>
        <a href="data:text/html,unsafe">C</a><a href="pigeon-mail://auth">D</a>
        <a href="https://user@example.test/">E</a><a href="//example.test">F</a>
        <a href="https://example.test/read?a=1&amp;b=2">Read</a>
        """#
        let body = await MailBody.render(html: html, plain: "")
        #expect(!String(body.text.characters).contains("hidden"))
        let links = body.text.runs.compactMap(\.link)
        #expect(links.count == 1)
        let link = try #require(links.first)
        #expect(link.scheme == "pigeon-link")
        #expect(body.destination(for: link)?.absoluteString == "https://example.test/read?a=1&b=2")
        #expect(body.destination(for: URL(string: "https://example.test/")!) == nil)
    }

    @Test
    func angleBracketLinksKeepTheirTargetWithoutShowingTheQuery() async throws {
        let target = "https://example.test/updates?ref=message"
        for html in ["<img src='https://example.test/pixel'>", "<div>Read &lt;\(target)&gt;.</div>"] {
            let body = await MailBody.render(html: html, plain: "Read <\(target)>.")
            #expect(String(body.text.characters) == "Read example.test/updates.")
            let link = try #require(body.text.runs.compactMap(\.link).first)
            #expect(body.destination(for: link)?.absoluteString == target)
        }
    }
}

struct MailHTMLTests {
    @Test
    func newsletterKeepsLayoutButtonsAndEmbeddedPictures() async throws {
        let html = #"""
        <html><head><style>@media (max-width:480px){.button{color:blue}}</style></head>
        <body bgcolor="#fff"><table width="640" cellpadding="16"><tr><td align="center">
        <img src="data:image/png;base64,AQID" width="80" alt="Logo">
        <a class="button" style="background:#fff" href="https://example.test/ticket?a=1&amp;b=2">Get ticket</a>
        </td></tr></table></body></html>
        """#
        let mail = try #require(await MailHTML.parse(html))
        #expect(mail.markup.contains("@media (max-width:480px)"))
        #expect(mail.markup.contains(#"<table width="640" cellpadding="16">"#))
        #expect(mail.markup.contains(#"class="button" style="background:#fff""#))
        #expect(mail.markup.contains("data:image/png;base64,AQID"))
        #expect(!mail.hasRemoteImages)
        #expect(mail.markup.contains("pigeon-link:0"))
        #expect(!mail.markup.contains("example.test"))
        #expect(mail.destination(for: URL(string: "pigeon-link:0")!)?.absoluteString == "https://example.test/ticket?a=1&b=2")
        #expect(mail.destination(for: URL(string: "pigeon-link:1")!) == nil)
    }

    @Test
    func imagePreferenceAndActiveContentFiltering() async throws {
        let html = #"""
        <meta http-equiv="refresh" content="0;url=https://example.test">
        <script>bad()</script><iframe src="https://example.test"></iframe>
        <table><tr><td onclick="bad()">Order details
        <form action="https://example.test"><input></form>
        <img src="https://example.test/banner.png" alt="Banner" onerror="bad()" srcset="https://example.test/x">
        <img src="https://example.test/hit.gif" width="1">
        <img src="http://example.test/insecure"><img src="data:image/svg+xml;base64,AA">
        <a href="javascript:bad()">Bad</a><a href="pigeon-mail://auth">Bad</a>
        <a href="https://user@example.test">Bad</a></td></tr></table>
        """#
        let blocked = try #require(await MailHTML.parse(html))
        #expect(blocked.hasRemoteImages)
        #expect(blocked.document.contains("img-src data:;"))
        #expect(!blocked.document.contains("example.test"))
        #expect(blocked.markup.contains("Banner"))
        let shown = try #require(await MailHTML.parse(html, loadImages: true))
        #expect(shown.document.contains("img-src data: https:;"))
        #expect(shown.markup.contains("https://example.test/banner.png"))
        #expect(shown.links.isEmpty)
        for invalid in ["bad()", "<iframe", "srcset", "hit.gif", "insecure", "svg+xml", "refresh", "<form"] {
            #expect(!shown.markup.contains(invalid))
        }
    }

    @Test
    func styledLettersUseNativeTextWithoutLosingQuotesOrLinks() async throws {
        let html = """
        <html><head><style>p.MsoNormal { color: black; }</style></head>
        <body bgcolor="white"><p class="MsoNormal"><span style="font: 11pt Calibri">Hello!</span></p>
        <p>Read <a href="https://example.test/notes">the notes</a></p>
        <blockquote><font face="Arial">Earlier reply</font></blockquote></body></html>
        """
        #expect(await MailHTML.parse(html, loadImages: true) == nil)
        let body = await MailBody.render(html: html, plain: "")
        #expect(String(body.text.characters) == "Hello!\n\nRead the notes\n\nEarlier reply")
        #expect(body.destination(for: URL(string: "pigeon-link:0")!)?.path == "/notes")
        let message = try #require(await MailHTML.parse(#"<a href="https://example.test" style="background:#000;color:white">Get ticket</a>"#))
        #expect(message.markup.contains("Get ticket"))
    }

    @Test
    func textAndImageOnlyFallbacks() async throws {
        #expect(await MailHTML.parse("<p>Hello <b>Joe</b></p>") == nil)
        #expect(await MailHTML.parse("<style>body{color:black}</style><script>bad()</script>") == nil)
        let image = try #require(await MailHTML.parse(#"<img src="https://example.test/receipt.png">"#))
        #expect(image.hasRemoteImages)
        #expect(!image.markup.contains("receipt.png"))
    }
}
