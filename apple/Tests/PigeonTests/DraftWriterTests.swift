import Foundation
import Testing
@testable import Pigeon

@MainActor
struct DraftWriterTests {
    private func draft(body: String = "", subject: String = "") throws -> ComposeDraft {
        let fields = try JSONSerialization.data(withJSONObject: ["id": "d", "account": "a", "revision": 1, "mode": "New", "from": "me@example.com",
            "fields": ["to": [String](), "cc": [String](), "bcc": [String](), "subject": subject, "body": body]])
        return ComposeDraft(try JSONDecoder().decode(DraftData.self, from: fields))
    }

    private func until(_ done: () -> Bool) async {
        for _ in 0..<500 where !done() { try? await Task.sleep(for: .milliseconds(2)) }
    }

    @Test func aFewWordsBecomeTheEmailAndUndoBringsBothBack() async throws {
        let draft = try draft(), writer = DraftWriter()
        writer.write(in: draft) { _ in Issue.record("Nobody asked"); return WrittenDraft(body: "") }
        writer.open()
        writer.wish = "  \n"
        writer.write(in: draft) { _ in Issue.record("Nothing to say"); return WrittenDraft(body: "") }
        #expect(writer.phase == .asking)
        writer.wish = " thank them "
        writer.write(in: draft) { wish in
            #expect(wish == "thank them")
            return WrittenDraft(body: "Thank you!", subject: "Thanks")
        }
        #expect(writer.phase == .writing && writer.isOpen && !writer.canUndo(in: draft))
        await until { writer.phase == .arriving }
        #expect(draft.fields.body == "Thank you!" && draft.fields.subject == "Thanks")
        writer.arrived()
        #expect(writer.phase == .resting && writer.canUndo(in: draft))
        writer.undo(in: draft)
        #expect(draft.fields.body.isEmpty && draft.fields.subject.isEmpty)
        #expect(!writer.canUndo(in: draft), "once is enough")
        writer.open()
        #expect(writer.wish == "thank them", "the same words again after Undo")
        writer.write(in: draft) { _ in WrittenDraft(body: "Thanks!") }
        await until { writer.phase == .arriving }
        writer.open()
        #expect(writer.wish.isEmpty, "a new request after a draft that stays")
    }

    @Test func aSubjectAndAnEditBelongToThePerson() async throws {
        let draft = try draft(body: "Tuesday works.", subject: "Call"), writer = DraftWriter()
        writer.open()
        writer.wish = "friendlier"
        writer.write(in: draft) { _ in WrittenDraft(body: "Tuesday works great!", subject: "Other") }
        await until { writer.phase == .arriving }
        #expect(draft.fields.subject == "Call")
        #expect(writer.canUndo(in: draft))
        draft.fields.body += " See you then."
        #expect(!writer.canUndo(in: draft))
        writer.undo(in: draft)
        #expect(draft.fields.body == "Tuesday works great! See you then.")
    }

    @Test func aFailureKeepsTheWordsAndTheDraft() async throws {
        let draft = try draft(body: "Hi"), writer = DraftWriter()
        writer.open()
        writer.wish = "longer"
        writer.write(in: draft) { _ in throw MailClientError.serverFault("The model is busy.") }
        await until { writer.phase == .asking }
        #expect(writer.problem == "The model is busy." && writer.wish == "longer" && draft.fields.body == "Hi")
        writer.close()
        #expect(writer.phase == .resting && writer.problem.isEmpty && writer.wish == "longer")
    }

    @Test func stoppingIgnoresTheAnswerThatStillArrives() async throws {
        let draft = try draft(), writer = DraftWriter()
        for leave in [DraftWriter.stop, DraftWriter.close] {
            var answered = false
            writer.open()
            writer.wish = "say hi"
            writer.write(in: draft) { _ in
                try? await Task.sleep(for: .milliseconds(20))
                answered = true
                return WrittenDraft(body: "Hi!")
            }
            leave(writer)()
            await until { answered }
            try await Task.sleep(for: .milliseconds(10))
            #expect(draft.fields.body.isEmpty && writer.phase != .arriving && writer.wish == "say hi")
        }
    }
}
