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
