import Foundation
import Testing
@testable import Pigeon

@MainActor
struct ComposeIdentitySwitchTests {
    private func accounts() throws -> [AccountEntry] {
        let json = #"""
        [
          {"info":{"id":"one"},"rights":{"can_send":true},"identities":[{"address":"one@example.com","verified":true}]},
          {"info":{"id":"two"},"rights":{"can_send":true},"identities":[{"address":"two@example.com","verified":true}]}
        ]
        """#
        return try JSONDecoder().decode([AccountEntry].self, from: Data(json.utf8))
    }

    private func draft(mode: String) throws -> ComposeDraft {
        let json = #"{"id":"draft","account":"one","revision":1,"mode":"\#(mode)","from":"one@example.com","fields":{"body":"Text"}}"#
        return ComposeDraft(try JSONDecoder().decode(DraftData.self, from: Data(json.utf8)), restoring: true)
    }

    private func saved(_ data: DraftData, _ fields: ComposeDraft.Fields, account: String) -> SaveDraftResponse {
        let savedFields = DraftFields(to: RecipientList.parse(fields.to), cc: RecipientList.parse(fields.cc),
                                      bcc: RecipientList.parse(fields.bcc), subject: fields.subject,
                                      body: fields.body, trackOpens: fields.trackOpens)
        return SaveDraftResponse(draft: DraftData(quote: nil, from: fields.from, id: data.id, account: account,
                                                  revision: data.revision + 1, mode: data.mode,
                                                  fields: savedFields, attachments: []), savedCopy: nil)
    }

    @Test
    func newMessageAcceptsTheSelectedVerifiedSendableOwner() async throws {
        let draft = try draft(mode: "New")
        draft.fields.from = "two@example.com"
        let saved = await draft.save(using: { data, fields in
            self.saved(data, fields, account: "two")
        }, accounts: try accounts())
        #expect(saved)
        #expect(draft.data.account == "two")
        #expect(!draft.hasChanges)
    }

    @Test
    func replyCannotMoveToAnotherAccount() async throws {
        let draft = try draft(mode: "Reply")
        draft.fields.from = "two@example.com"
        let saved = await draft.save(using: { data, fields in
            self.saved(data, fields, account: "two")
        }, accounts: try accounts())
        #expect(!saved)
        #expect(draft.data.account == "one")
        #expect(draft.hasChanges)
    }
}
