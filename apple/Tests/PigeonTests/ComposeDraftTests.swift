import Foundation
import Testing
@testable import Pigeon

@MainActor
struct ComposeDraftTests {
    private func draft() throws -> ComposeDraft {
        let json = #"{"id":"draft","account":"one","revision":1,"from":"a@example.com","fields":{"body":"First"}}"#
        return ComposeDraft(try JSONDecoder().decode(DraftData.self, from: Data(json.utf8)), restoring: true)
    }

    private func response(_ data: DraftData, _ fields: ComposeDraft.Fields) -> SaveDraftResponse {
        let saved = DraftFields(to: RecipientList.parse(fields.to), cc: RecipientList.parse(fields.cc),
                                bcc: RecipientList.parse(fields.bcc), subject: fields.subject,
                                body: fields.body, trackOpens: fields.trackOpens)
        return SaveDraftResponse(draft: DraftData(quote: nil, from: fields.from, id: data.id, account: data.account,
                                                 revision: data.revision + 1, mode: "New", fields: saved, attachments: []),
                                 savedCopy: nil)
    }

    @Test
    func eachFieldNeedsASaveOnlyAfterAnEdit() async throws {
        let draft = try draft()
        let original = draft.fields
        for key in [\ComposeDraft.Fields.to, \.cc, \.bcc, \.subject, \.body, \.from] {
            draft.fields[keyPath: key] = "b@example.com"
            #expect(draft.hasChanges)
            draft.fields = original
        }
        draft.fields.trackOpens.toggle()
        #expect(draft.hasChanges)
        draft.fields = original
        let success = await draft.save { _, _ in
            Issue.record("Opening a draft must not write to the server.")
            throw MailClientError.invalidResponse
        }
        #expect(success)
    }

    @Test
    func editsDuringSaveUseTheReturnedRevision() async throws {
        let draft = try draft()
        draft.fields.body = "Second"
        let (started, signal) = AsyncStream<Void>.makeStream()
        let (permission, release) = AsyncStream<Void>.makeStream()
        let first = Task {
            await draft.save { data, fields in
                signal.finish()
                for await _ in permission { }
                #expect(!Task.isCancelled)
                #expect(fields.body == "Second")
                #expect(!fields.trackOpens)
                return response(data, fields)
            }
        }
        for await _ in started { }
        first.cancel() // SwiftUI cancels the previous debounce when the user types.
        draft.fields.body = "Third"
        draft.fields.trackOpens = true
        draft.action = .send
        release.finish()
        let ready = await draft.save { data, fields in
            #expect(data.revision == 2)
            #expect(fields.body == "Third")
            #expect(fields.trackOpens)
            return response(data, fields)
        }
        #expect(await first.value)
        #expect(ready)
        #expect(!draft.hasChanges)
        #expect(draft.data.revision == 3)
    }

    @Test
    func aConflictAndAMissingTrackingChoiceKeepEditsVisible() async throws {
        let draft = try draft()
        draft.fields.body = "Local"
        draft.fields.trackOpens = true
        let conflict = await draft.save { _, _ in throw MailClientError.serverFault("Changed elsewhere") }
        #expect(!conflict)
        #expect(draft.error == "Changed elsewhere")
        #expect(draft.fields.body == "Local")
        #expect(draft.hasChanges)
        let mismatch = await draft.save { data, fields in
            var returned = fields
            returned.trackOpens = false
            return response(data, returned)
        }
        #expect(!mismatch)
        #expect(draft.hasChanges)
        #expect(draft.fields.trackOpens)
        #expect(draft.data.revision == 2)
        let retry = await draft.save(using: response)
        #expect(retry)
        #expect(draft.error.isEmpty)
        #expect(!draft.hasChanges)
    }

    @Test
    func aCopyKeepsTheQuoteAndWritesOnlyTheNewDraft() async throws {
        let original = #"{"id":"reply","account":"one","revision":8,"mode":"Reply","quote":"> Earlier message"}"#
        let draft = ComposeDraft(try JSONDecoder().decode(DraftData.self, from: Data(original.utf8)))
        draft.fields.body = "Local reply"
        draft.fields.to = "a@example.com"
        draft.fields.bcc = "private@example.com"
        draft.fields.trackOpens = true
        let copy = #"{"id":"copy","account":"one","revision":1,"mode":"New"}"#
        try draft.moveEdits(to: JSONDecoder().decode(DraftData.self, from: Data(copy.utf8)))
        let success = await draft.save { data, fields in
            #expect(data.id == "copy")
            #expect(data.revision == 1)
            #expect(fields.body == "Local reply\n\n> Earlier message")
            #expect(fields.bcc == "private@example.com")
            #expect(fields.trackOpens)
            return response(data, fields)
        }
        #expect(success)
        #expect(!draft.hasChanges)
    }

    @Test
    func reauthenticationRestoresOnlyTheMatchingAccountAndNeverResumesSend() throws {
        let draft = try draft()
        draft.action = .send
        draft.fields.bcc = "private@example.com"
        draft.fields.body = "Unsaved"
        let json = #"[{"info":{"id":"other"}},{"info":{"id":"one"}}]"#
        let accounts = try JSONDecoder().decode([AccountEntry].self, from: Data(json.utf8))
        #expect(draft.resume(in: [accounts[0]]) == nil)
        let resumed = try #require(draft.resume(in: accounts))
        #expect(resumed.fields == draft.fields)
        #expect(resumed.hasChanges)
        #expect(resumed.action == nil)
        #expect(resumed.saving == nil)
    }

    @Test
    func aNewDraftReachesTheServerOnlyAfterAnEdit() async throws {
        let draft = ComposeDraft(newFrom: "a@example.com", account: "one")
        #expect(draft.isLocal && draft.isFresh && !draft.hasChanges)
        #expect(await draft.save(using: { _, _ in throw MailClientError.invalidResponse }))
        draft.fields.to = "ada@example.com, "
        draft.fields.body = "Hello"
        var created = 0
        let begin: @MainActor (String) async throws -> DraftData = { account in
            created += 1
            return DraftData(quote: nil, from: "a@example.com", id: "server", account: account, revision: 1, mode: "New", fields: nil, attachments: [])
        }
        // A failed first save must not start a second draft.
        #expect(await draft.save(using: { _, _ in throw MailClientError.serverFault("Offline") }, creating: begin) == false)
        let retried = await draft.save(using: { data, fields in
            #expect(data.id == "server")
            return response(data, fields)
        }, creating: begin)
        #expect(retried)
        #expect(created == 1)
        #expect(!draft.isLocal && !draft.isFresh && !draft.hasChanges)
    }

    @Test
    func turningAnAddressIntoAChipIsNotAnEdit() throws {
        let json = #"{"id":"reply","account":"one","revision":1,"mode":"Reply","from":"a@example.com","fields":{"to":["ada@example.com"]}}"#
        let draft = ComposeDraft(try JSONDecoder().decode(DraftData.self, from: Data(json.utf8)))
        draft.fields.to = RecipientDraft.finished(draft.fields.to)
        #expect(draft.fields.to == "ada@example.com, ")
        #expect(!draft.hasChanges)
        draft.fields.to = ""
        #expect(draft.hasChanges)
    }
}
