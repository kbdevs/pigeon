import Foundation
import Testing
@testable import Pigeon

struct MailTextTests {
    @Test(arguments: [
        ("Hi Ethan & @Team<mailto:team@example.com>, Wanted to check back", "Hi Ethan & @Team, Wanted to check back"),
        ("[image: Google] App password created to sign in", "App password created to sign in"),
        ("parchment.com ( www.parchment.com ) Thank you", "parchment.com Thank you"),
        ("Real meals, on us. \u{34F} \u{200C} \u{34F} \u{200C}", "Real meals, on us."),
        ("Yes, that works! On Sun, Dec 20, 2026 at 6:30 PM Morgan Reed <morg", "Yes, that works!"),
        ("All good! On Wed, 9 Dec 2026 at 18:18, Avery wrote", "All good!"),
        ("See https://example.test/a/long/path?with=tracking today", "See example.test today"),
        ("On Friday we ship. Bring cake.", "On Friday we ship. Bring cake."),
        ("Family trip 👨‍👩‍👧 photos", "Family trip 👨‍👩‍👧 photos"),
        ("", ""),
    ]) func previewsShowOnlyTheWords(raw: String, clean: String) {
        #expect(MailText.preview(raw) == clean)
    }

    @Test(arguments: [("4821", "4821"), ("48213", "48213"), ("482913", "482 913"), ("7710342", "771 0342"),
                      ("30719264", "3071 9264"), ("M4P-2TQ", "M4P-2TQ"), ("k3x9m2pq", "k3x9m2pq")])
    func codesReadInGroups(code: String, shown: String) {
        #expect(MailText.spaced(code: code) == shown)
    }

    @Test func previewsDoNotRepeatTheSubject() {
        #expect(MailText.preview("Security alert New sign-in on Mac", subject: "Security alert") == "New sign-in on Mac")
        #expect(MailText.preview("Security alert", subject: "Security alert") == "Security alert")
    }

    @Test func aPlainReplySplitsFromItsHistory() {
        let wrapped = MailText.splitReply("Sounds good.\n\nOn Mon, Dec 14, 2026 at 8:02 AM Morgan Reed\n<morgan@example.com> wrote:\n> Hi\n> there")
        #expect(wrapped.reply == "Sounds good.")
        #expect(wrapped.earlier?.hasPrefix("On Mon, Dec 14") == true)
        let outlook = MailText.splitReply("Thanks.\n\nFrom: Ada <ada@example.com>\nSent: Thursday\nTo: Lin\nSubject: Notes\n\nHello")
        #expect(outlook.reply == "Thanks.")
        // An answer below a quote is part of the message, and so is a forwarded message on its own.
        let inline = "> Is Tuesday fine?\n\nYes, Tuesday is fine."
        #expect(MailText.splitReply(inline).earlier == nil)
        #expect(MailText.splitReply("Hello.\n> Is Tuesday fine?\n\nYes.").earlier == nil)
        #expect(MailText.splitReply("On my way. She wrote: hello").earlier == nil)
        #expect(MailText.splitReply("From: Ada\nSent: Thursday\nTo: Lin\n\nHello").earlier == nil)
    }

    @Test func htmlHistoryFoldsAndLosesNothing() async throws {
        let gmail = #"<div>Works for me.</div><div class="gmail_quote"><div>On Sunday Ada wrote:</div><blockquote>Is 4:30 fine?</blockquote></div>"#
        let folded = await MailBody.render(html: gmail, plain: "", foldReplies: true)
        #expect(String(folded.text.characters) == "Works for me.")
        #expect(String(folded.earlier.characters) == "On Sunday Ada wrote:\n\nIs 4:30 fine?")
        let whole = await MailBody.render(html: gmail, plain: "")
        #expect(String(whole.text.characters).contains("Is 4:30 fine?") && whole.earlier.characters.isEmpty)

        // Outlook marks where history starts. Everything after it belongs to the history, at any depth.
        let outlook = #"<div><p>Cheers</p><div><div style="border:none;border-top:solid #E1E1E1 1.0pt;padding:3.0pt"><p>From: Ada</p></div></div><p>First note</p></div><p>Second note</p>"#
        let split = await MailBody.render(html: outlook, plain: "", foldReplies: true)
        #expect(String(split.text.characters) == "Cheers")
        for part in ["From: Ada", "First note", "Second note"] { #expect(String(split.earlier.characters).contains(part)) }

        let forward = #"<div>FYI</div><div class="gmail_quote"><div>---------- Forwarded message ---------</div><p>The news</p></div>"#
        let kept = await MailBody.render(html: forward, plain: "", foldReplies: true)
        #expect(String(kept.text.characters).contains("The news") && kept.earlier.characters.isEmpty)
        let only = await MailBody.render(html: #"<div class="gmail_quote"><p>Nothing above this</p></div>"#, plain: "", foldReplies: true)
        #expect(String(only.text.characters) == "Nothing above this")
    }

    @Test func designedMailHidesHistoryUntilAsked() async throws {
        let html = #"<table><tr><td>Your order shipped</td></tr></table><blockquote type="cite"><p>Older mail</p></blockquote>"#
        let page = try #require(await MailHTML.parse(html, foldReplies: true))
        #expect(page.hasEarlier)
        #expect(page.markup.contains(#"<div class="pigeon-earlier"><blockquote"#))
        #expect(page.document(showEarlier: false).contains(".pigeon-earlier { display: none"))
        #expect(!page.document(showEarlier: true).contains("display: none !important"))
        #expect(try #require(await MailHTML.parse(html)).hasEarlier == false)
    }

    @Test func sectionsFollowTheCalendarDay() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        func at(_ month: Int, _ day: Int, _ hour: Int) throws -> Date {
            try #require(calendar.date(from: DateComponents(year: 2026, month: month, day: day, hour: hour)))
        }
        let now = try at(12, 21, 0)
        #expect(InboxSection(now, now: now, calendar: calendar) == .today)
        #expect(InboxSection(try at(12, 20, 23), now: now, calendar: calendar) == .yesterday)
        #expect(InboxSection(try at(12, 15, 1), now: now, calendar: calendar) == .week)
        #expect(InboxSection(try at(12, 14, 23), now: now, calendar: calendar) == .month(try at(12, 1, 0)))
        #expect(InboxSection(now.addingTimeInterval(9000), now: now, calendar: calendar) == .today)
    }

    @Test func recipientsSplitIntoFinishedAndTyping() {
        let draft = RecipientDraft("ada@example.com, Casey B")
        #expect(draft.done == ["ada@example.com"] && draft.typing == "Casey B")
        #expect(RecipientDraft("ada@example.com, Casey ").typing == "Casey ")
        #expect(RecipientDraft.finished("ada@example.com") == "ada@example.com, ")
        #expect(RecipientDraft.finished("ada") == "ada")
        for good in ["a@b.co", "first.last+tag@mail.example.org"] { #expect(RecipientDraft.isAddress(good)) }
        for bad in ["ada", "ada@example", "a b@example.com", "Ada <ada@example.com>", "@example.com"] { #expect(!RecipientDraft.isAddress(bad)) }
    }

    @Test func accountLabelsStayShortAndClear() {
        #expect(AccountEntry.label(for: "morganreed@gmail.com") == "morganreed")
        #expect(AccountEntry.label(for: "team@northstar.com") == "team@northstar")
        #expect(AccountEntry.label(for: "reedm4@my.lakeside.edu") == "reedm4@lakeside")
        #expect(AccountEntry.label(for: "ada@mail.example.co.uk") == "ada@example")
        #expect(MailboxGroup(scope: MailboxGroup.work.scope) == .work)
        #expect(MailboxGroup(scope: "@inboxes") == nil)
    }

    @Test func suggestionsPreferNameStartsAndSkipRobots() throws {
        func row(_ name: String, _ address: String) throws -> ThreadRow {
            let json = #"{"key":{"account":"one","id":"\#(address)\#(name)"},"facts":{"sender":"\#(name)","sender_address":"\#(address)"}}"#
            return try JSONDecoder().decode(ThreadRow.self, from: Data(json.utf8))
        }
        let rows = [try row("Joanna Avers", "joanna@example.com"), try row("Mail Aver", "no-reply@example.com"),
                    try row("Avery Dang", "avery@example.com"), try row("Avery Dang", "AVERY@example.com"), try row("Slavery Museum", "info@example.org")]
        #expect(MailModel.people(in: rows, matching: "aver").compactMap(\.address) == ["joanna@example.com", "avery@example.com", "info@example.org"])
    }

    @Test func paperKnowsLightFromDark() throws {
        #expect(try #require(Paper(css: "rgb(255, 253, 249)")).isLight)
        #expect(try #require(Paper(css: "rgba(31, 31, 31, 1)")).isLight == false)
        #expect(Paper(css: "color(srgb 1 1 1)") == nil)
    }

    @Test func providersFollowTheAddress() {
        #expect(MailProvider(address: "a@me.com") == .icloud)
        #expect(MailProvider(address: " a@mail.yahoo.com ") == .yahoo)
        #expect(MailProvider(address: "a@notgmail.com") == nil)
    }
}
