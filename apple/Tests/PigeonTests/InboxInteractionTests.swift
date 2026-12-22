import Foundation
import Testing
@testable import Pigeon

struct InboxInteractionTests {
    private let key = MailKey(account: "one", id: "a")
    private func view() throws -> ViewData {
        let json = #"""
        {"rows":[{"Thread":{"key":{"account":"one","id":"a"},"facts":{"unread":true,"starred":false,"category":"Transactions"}}}],
         "next":"40","active_tab":"all","tabs":[
         {"id":"primary","name":"Primary","unread":3},
         {"id":"transactions","name":"Transactions","unread":1010},
         {"id":"all","name":"All Mail","unread":1013}]}
        """#
        return try JSONDecoder().decode(ViewData.self, from: Data(json.utf8))
    }

    @Test func readingChangesOnlyItsCategoryAndAllMail() throws {
        var page = try view()
        page.apply(.read(true), to: key, starredOnly: false)
        page.apply(.read(true), to: key, starredOnly: false)
        #expect(page.tabs?.compactMap(\.unread) == [3, 1009, 1012])
        page.apply(.star(true), to: key, starredOnly: false)
        guard case let .thread(row) = page.rows?.first else { Issue.record("Missing row"); return }
        #expect(row.facts?.unread == false && row.facts?.starred == true)
        page.apply(.read(false), to: key, starredOnly: false)
        #expect(page.tabs?.compactMap(\.unread) == [3, 1010, 1013])
    }

    @Test func filingAMessageMovesItsCountAndLeavesOnlyTheOpenFilter() throws {
        var page = try view()
        page.apply(.file("Primary"), to: key, starredOnly: false)
        #expect(page.tabs?.compactMap(\.unread) == [4, 1009, 1013])
        guard case let .thread(row) = page.rows?.first else { Issue.record("All Mail keeps it"); return }
        #expect(row.facts?.category == "Primary" && page.next == "40")
        let open = #"{"rows":[{"Thread":{"key":{"account":"one","id":"a"},"facts":{"unread":false,"category":"Primary"}}}],"next":"40","active_tab":"primary","tabs":[{"id":"primary","name":"Primary","unread":3}]}"#
        var primary = try JSONDecoder().decode(ViewData.self, from: Data(open.utf8))
        primary.apply(.file("Updates"), to: key, starredOnly: false)
        #expect(primary.rows?.isEmpty == true && primary.next == "39" && primary.tabs?.first?.unread == 3, "read mail is in no count")
        #expect(MessageAction.file("Updates").finished(1) == "Moved to Updates")
        #expect(MessageAction.file("Updates").finished(3) == "3 messages moved to Updates")
    }

    @Test func removingRowsPreservesOffsetAndDuplicatePagesStop() throws {
        var page = try view()
        page.apply(.archive, to: key, starredOnly: false)
        #expect(page.rows?.isEmpty == true && page.next == "39")
        page = try view()
        page.appendPage(try view())
        #expect(page.rows?.count == 1 && page.next == nil)
        page.apply(.star(false), to: key, starredOnly: true)
        #expect(page.rows?.isEmpty == true)
    }

    @Test func theListOffersACodeOnlyWhileItIsNew() throws {
        func row(_ signin: String) throws -> ThreadRow {
            let json = #"{"key":{"account":"one","id":"a"},"facts":{"date":1000000000},"signin":\#(signin)}"#
            return try JSONDecoder().decode(ThreadRow.self, from: Data(json.utf8))
        }
        let arrived = Date(timeIntervalSince1970: 1_000_000), mail = try row(#"{"code":"482913"}"#)
        #expect(mail.freshCode(now: arrived.addingTimeInterval(59 * 60)) == "482913")
        #expect(mail.freshCode(now: arrived.addingTimeInterval(61 * 60)) == nil)
        #expect(mail.code == "482913", "the menu and the open message keep it")
        #expect(try row("null").code == nil)
        let message = #"{"text":"Hi","signin":{"code":"482913"}}"#
        #expect(try JSONDecoder().decode(ReaderMessage.self, from: Data(message.utf8)).code == "482913")
        #expect(try JSONDecoder().decode(ReaderMessage.self, from: Data(#"{"text":"Hi"}"#.utf8)).code == nil, "an older server sends nothing")
    }

    @Test func turningAnAccountOffRemovesOnlyItsRows() throws {
        var page = try view()
        let other = #"{"rows":[{"Thread":{"key":{"account":"two","id":"b"}}}],"next":"80"}"#
        page.appendPage(try JSONDecoder().decode(ViewData.self, from: Data(other.utf8)))
        page.removeRows(from: "one")
        #expect(page.rows?.map(\.id) == ["two\u{1f}b"] && page.next == "1", "the next page starts after the rows that are left")
    }

    @Test func unreadRowsComeOutOfAListThisDeviceAlreadyHas() throws {
        var page = try view()
        let read = #"{"rows":[{"Thread":{"key":{"account":"one","id":"b"},"facts":{"unread":false}}}],"next":"80"}"#
        page.appendPage(try JSONDecoder().decode(ViewData.self, from: Data(read.utf8)))
        let unread = try #require(page.unreadRows())
        #expect(unread.rows?.map(\.id) == ["one\u{1f}a"] && unread.next == nil, "an offset into the full list would skip mail here")
        page.apply(.read(true), to: key, starredOnly: false)
        #expect(page.unreadRows() == nil, "a later page can still hold unread mail")
        page.next = nil
        #expect(page.unreadRows()?.rows?.isEmpty == true)
    }

    @Test @MainActor func unreadFilterStaysOnInEveryInboxAndAfterARestart() async throws {
        // A store of its own. The real one belongs to the app on this Mac, which has no button to turn this off.
        let name = "unread-filter-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let model = MailModel(defaults: defaults)
        #expect(!model.unreadOnly)
        await model.toggleUnreadOnly()
        await model.selectScope("one/inbox")
        #expect(model.unreadOnly)

        await model.selectScope("@starred")
        #expect(!model.unreadOnly, "Starred opens in full")
        await model.toggleUnreadOnly()
        await model.toggleUnreadOnly()
        #expect(MailModel(defaults: defaults).unreadOnly, "filtering Starred leaves the inboxes alone")
        await model.selectScope("@inboxes")
        #expect(model.unreadOnly)

        await model.toggleUnreadOnly()
        #expect(!MailModel(defaults: defaults).unreadOnly)
    }

    @Test @MainActor func accountsAreInTheInboxUnlessTheServerSaysOtherwise() throws {
        let json = #"{"accounts":[{"info":{"id":"one"}},{"info":{"id":"two"},"in_inbox":false},{"info":{"id":"three"},"in_inbox":true}]}"#
        let accounts = try #require(JSONDecoder().decode(DirectoryData.self, from: Data(json.utf8)).accounts)
        let model = MailModel()
        #expect(accounts.map(model.inInbox) == [true, false, true])
    }

    @Test func suggestedGroups() {
        #expect(MailboxGroup.suggested(for: "person@outlook.com") == .personal)
        #expect(MailboxGroup.suggested(for: "name@office.example") == .work)
        #expect(MailboxGroup.suggested(for: "student@college.edu") == .school)
        #expect(MailboxGroup.suggested(for: "012345@district.org") == .school)
    }
}
