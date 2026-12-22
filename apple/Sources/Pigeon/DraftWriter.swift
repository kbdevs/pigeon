import Foundation
import Observation

/// What the model wrote. A subject only comes with a new message that has none.
struct WrittenDraft: Decodable, Equatable {
    let body: String
    var subject: String?
}

/// Turns a few words into a whole email inside a draft, and can take it back.
@Observable
@MainActor
final class DraftWriter {
    enum Phase { case resting, asking, writing, arriving }

    private struct Version: Equatable {
        let body, subject: String

        @MainActor init(_ draft: ComposeDraft) {
            body = draft.fields.body
            subject = draft.fields.subject
        }

        @MainActor func restore(in draft: ComposeDraft) {
            draft.fields.body = body
            draft.fields.subject = subject
        }
    }

    private(set) var phase = Phase.resting
    /// What the email should say. It survives a failure, Stop and Undo, so nobody types it twice.
    var wish = ""
    private(set) var problem = ""
    @ObservationIgnored private var task: Task<Void, Never>?
    private var last: (wish: String, before: Version, after: Version)?

    var isOpen: Bool { phase == .asking || phase == .writing }

    func open() {
        guard !isOpen else { return }
        // Those words became a draft. The next ones are a new request.
        if last != nil { wish = "" }
        problem = ""
        phase = .asking
    }

    func close() {
        task?.cancel()
        problem = ""
        phase = .resting
    }

    func write(in draft: ComposeDraft, asking model: @escaping @MainActor (String) async throws -> WrittenDraft) {
        guard phase == .asking, let words = wish.nonEmpty else { return }
        phase = .writing
        problem = ""
        let before = Version(draft)
        task = Task {
            do {
                let written = try await model(words)
                guard !Task.isCancelled else { return }
                draft.fields.body = written.body
                if draft.fields.subject.nonEmpty == nil, let subject = written.subject?.nonEmpty { draft.fields.subject = subject }
                last = (words, before, Version(draft))
                phase = .arriving
            } catch {
                guard !Task.isCancelled else { return }
                problem = error is CancellationError ? "" : error.localizedDescription
                phase = .asking
            }
        }
    }

    /// Back to the words, which are still there.
    func stop() {
        guard phase == .writing else { return }
        task?.cancel()
        phase = .asking
    }

    /// The whole text is on the page.
    func arrived() {
        if phase == .arriving { phase = .resting }
    }

    /// Only while the text is still the model’s. After an edit it belongs to the person.
    func canUndo(in draft: ComposeDraft) -> Bool {
        !isOpen && last?.after.body == draft.fields.body
    }

    func undo(in draft: ComposeDraft) {
        guard canUndo(in: draft), let last else { return }
        last.before.restore(in: draft)
        wish = last.wish
        self.last = nil   // Opening the bar again finds the same words.
        phase = .resting
    }
}
