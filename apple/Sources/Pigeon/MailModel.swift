import Foundation
import AuthenticationServices
import CryptoKit
import Observation

enum MessageAction {
    case archive, trash, read(Bool), star(Bool), file(String)

    var command: Any {
        switch self {
        case .archive: "Archive"
        case .trash: "Trash"
        case .read(let value): ["Read": value]
        case .star(let value): ["Star": value]
        case .file(let category): ["File": category]
        }
    }

    func finished(_ count: Int) -> String {
        let messages = "\(count) messages "
        return switch self {
        case .archive: count == 1 ? "Archived" : messages + "archived"
        case .trash: count == 1 ? "Moved to Trash" : messages + "moved to Trash"
        case .read(true): count == 1 ? "Marked as read" : messages + "marked as read"
        case .read(false): count == 1 ? "Marked as unread" : messages + "marked as unread"
        case .star(true): count == 1 ? "Starred" : messages + "starred"
        case .star(false): count == 1 ? "Star removed" : "Star removed from \(count) messages"
        case .file(let category): (count == 1 ? "Moved to " : messages + "moved to ") + category
        }
    }
}

struct LeavingDraft {
    let draft: ComposeDraft
    let sending: Bool
}

/// One line at the bottom of the screen, with at most one thing to do about it.
struct MailNotice: Identifiable {
    let id = UUID()
    let text: String
    var button: String?
    var run: (@MainActor () -> Void)?
}

extension ViewData {
    mutating func apply(_ action: MessageAction, to key: MailKey, starredOnly: Bool) {
        guard let index = rows?.firstIndex(where: {
            if case let .thread(row) = $0 { return row.key == key }
            return false
        }), case var .thread(row) = rows?[index] else { return }
        if case .file(let category) = action { return file(row, at: index, under: category) }
        let before = row.facts?.unread == true
        var remove = false
        switch action {
        case .read(let read): row.facts?.unread = !read
        case .star(let star):
            row.facts?.starred = star
            remove = starredOnly && !star
        case .archive, .trash, .file: remove = true
        }
        if remove {
            removeRow(at: index)
        } else {
            rows?[index] = .thread(row)
        }
        let after = !remove && row.facts?.unread == true
        guard before != after, var tabs else { return }
        for i in tabs.indices where tabs[i].id == "all" || tabs[i].id == (row.facts?.category?.lowercased() ?? activeTab) {
            tabs[i].unread = max(0, (tabs[i].unread ?? 0) + (after ? 1 : -1))
        }
        self.tabs = tabs
    }

    private mutating func removeRow(at index: Int) {
        rows?.remove(at: index)
        // Pigeon uses an offset into the current result set.
        if let next, let offset = Int(next) { self.next = String(max(0, offset - 1)) }
    }

    /// The open filter loses the message. All Mail, Starred and search keep it.
    private mutating func file(_ row: ThreadRow, at index: Int, under category: String) {
        var row = row
        let old = row.facts?.category?.lowercased(), new = category.lowercased()
        row.facts?.category = category
        if let activeTab, activeTab != "all", activeTab != new { removeRow(at: index) } else { rows?[index] = .thread(row) }
        guard row.facts?.unread == true, old != new, var tabs else { return }
        for i in tabs.indices {
            if tabs[i].id == old { tabs[i].unread = max(0, (tabs[i].unread ?? 0) - 1) }
            if tabs[i].id == new { tabs[i].unread = (tabs[i].unread ?? 0) + 1 }
        }
        self.tabs = tabs
    }

    /// Takes one account out of a list that mixes several.
    mutating func removeRows(from account: String) {
        rows?.removeAll { if case let .thread(row) = $0 { row.key.account == account } else { false } }
        if next != nil { next = String(rows?.count ?? 0) }
    }

    /// The unread mail in a list this device already has. Nil when only a later page could have some.
    func unreadRows() -> ViewData? {
        var unread = self
        unread.rows?.removeAll { if case let .thread(row) = $0 { row.facts?.unread != true } else { false } }
        if next != nil, unread.rows?.isEmpty != false { return nil }
        unread.next = nil   // The offset counted rows that are gone.
        return unread
    }

    mutating func appendPage(_ page: ViewData) {
        var seen = Set((rows ?? []).map(\.id))
        rows = (rows ?? []) + (page.rows ?? []).filter { seen.insert($0.id).inserted }
        next = page.next == next || page.rows?.isEmpty != false ? nil : page.next
    }
}

enum AppScreen: Equatable {
    case loading
    case signIn
    case mail
}

@Observable
@MainActor
final class ComposeDraft: Identifiable {
    struct Fields: Equatable {
        var to, cc, bcc, subject, body, from: String
        var trackOpens: Bool

        init(_ draft: DraftData) {
            to = draft.fields?.to?.joined(separator: ", ") ?? ""
            cc = draft.fields?.cc?.joined(separator: ", ") ?? ""
            bcc = draft.fields?.bcc?.joined(separator: ", ") ?? ""
            subject = draft.fields?.subject ?? ""
            body = draft.fields?.body ?? ""
            from = draft.from ?? ""
            trackOpens = draft.fields?.trackOpens == true
        }

        // The server stores lists of addresses. A typed comma or space is not an edit.
        static func == (a: Fields, b: Fields) -> Bool {
            a.subject == b.subject && a.body == b.body && a.from == b.from && a.trackOpens == b.trackOpens &&
                [\Fields.to, \.cc, \.bcc].allSatisfy { RecipientList.parse(a[keyPath: $0]) == RecipientList.parse(b[keyPath: $0]) }
        }
    }

    enum Action { case close, discard, send, copy }

    let id: String
    /// True until something was saved. An untouched draft leaves nothing behind.
    private(set) var isFresh: Bool
    private(set) var data: DraftData
    var fields: Fields
    private var saved: Fields?
    private(set) var saving: Task<Bool, Never>?
    var action: Action?
    var error = ""
    var hasChanges: Bool { fields != saved }

    init(_ draft: DraftData, restoring: Bool = false) {
        id = draft.id.nonEmpty ?? UUID().uuidString
        isFresh = !restoring
        data = draft
        let initial = Fields(draft)
        saved = initial
        fields = initial
        if !restoring { fields.trackOpens = false }
    }

    /// Opens at once. Revision 0 means the server has not heard of this draft yet.
    convenience init(newFrom address: String, account: String) {
        self.init(DraftData(quote: nil, from: address, id: "", account: account, revision: 0,
                            mode: "New", fields: nil, attachments: []))
    }

    var isLocal: Bool { data.revision == 0 }

    func resume(in accounts: [AccountEntry]) -> ComposeDraft? {
        guard accounts.contains(where: { $0.info?.id == data.account }) else { return nil }
        // Keep the edits, but never resume an old session's send or discard.
        let resumed = ComposeDraft(data, restoring: true)
        resumed.fields = fields
        resumed.saved = saving == nil ? saved : nil
        return resumed
    }

    func moveEdits(to copy: DraftData) throws {
        guard copy.account == data.account, copy.id != data.id, data.attachments?.isEmpty != false else {
            throw MailClientError.invalidResponse
        }
        // A new message has no reply thread. Keep the original quote as plain text.
        if let quote = data.quote, !quote.isEmpty { fields.body += "\n\n" + quote }
        data = copy
        saved = nil
    }

    func save(using write: @escaping @MainActor (DraftData, Fields) async throws -> SaveDraftResponse,
              creating create: (@MainActor (String) async throws -> DraftData)? = nil,
              accounts: [AccountEntry] = []) async -> Bool {
        let requestedAction = action
        while let saving {
            guard await saving.value else { return false }
        }
        guard !Task.isCancelled, requestedAction == action else { return false }
        guard hasChanges else { return true }

        // Cancelling the debounce must never cancel a write that may have reached the server.
        let submitted = fields
        let task = Task {
            defer { saving = nil }
            do {
                if isLocal, let create { data = try await create(data.account) }
                let response = try await write(data, submitted)
                guard let draft = response.draft ?? response.savedCopy?.draft,
                      let fields = draft.fields,
                      draft.id == data.id || draft.id == response.savedCopy?.draft?.id,
                      Self.savedAccountIsValid(draft.account, for: data, from: submitted.from, in: accounts) else {
                    throw MailClientError.invalidResponse
                }
                data = draft
                guard (fields.trackOpens ?? false) == submitted.trackOpens else {
                    throw MailClientError.serverFault("Pigeon couldn’t save your tracking choice. Try again before you send.")
                }
                guard fields.to ?? [] == RecipientList.parse(submitted.to),
                      fields.cc ?? [] == RecipientList.parse(submitted.cc),
                      fields.bcc ?? [] == RecipientList.parse(submitted.bcc),
                      fields.subject ?? "" == submitted.subject, fields.body ?? "" == submitted.body,
                      draft.from ?? "" == submitted.from else {
                    throw MailClientError.invalidResponse
                }
                saved = submitted
                isFresh = false
                error = ""
                return true
            } catch {
                saved = nil
                self.error = error.localizedDescription
                return false
            }
        }
        saving = task
        return await task.value
    }

    static func sendableOwner(of address: String, in accounts: [AccountEntry]) -> String? {
        let owners = accounts.compactMap { account -> String? in
            guard account.rights?.canSend == true,
                  account.identities?.contains(where: {
                      $0.verified && $0.address.caseInsensitiveCompare(address) == .orderedSame
                  }) == true else { return nil }
            return account.info?.id
        }
        return owners.count == 1 ? owners[0] : nil
    }

    private static func savedAccountIsValid(_ savedAccount: String, for data: DraftData,
                                            from address: String, in accounts: [AccountEntry]) -> Bool {
        guard data.mode == "New", let owner = sendableOwner(of: address, in: accounts) else {
            return savedAccount == data.account
        }
        return savedAccount == owner
    }
}

@Observable
@MainActor
final class MailModel {
    private let defaults: UserDefaults
    private var groups: [String: String]

    func group(for account: AccountEntry) -> MailboxGroup {
        groups[account.id].flatMap(MailboxGroup.init(rawValue:)) ?? MailboxGroup.suggested(for: account.address)
    }

    func setGroup(_ group: MailboxGroup, for account: AccountEntry) {
        groups[account.id] = group.rawValue
        defaults.set(groups, forKey: "mailboxGroups")
    }

    /// Inbox choices the server has not confirmed yet. They win over what it last said.
    private var inboxChoices: [String: Bool] = [:]
    @ObservationIgnored private var inboxSaves = 0
    @ObservationIgnored private var lastInboxSave: Task<Bool, Never>?

    func inInbox(_ account: AccountEntry) -> Bool { inboxChoices[account.id] ?? account.inInbox ?? true }
    var inboxAccounts: [AccountEntry] { accounts.filter(inInbox) }
    var inboxUnread: Int { inboxAccounts.reduce(0) { $0 + unread(in: $1) } }

    /// Every device follows this choice. The account keeps its own inbox, its group and its place in search.
    /// Returns false when the server did not save it.
    func setInInbox(_ shown: Bool, for account: AccountEntry) async -> Bool {
        guard let client, let id = account.info?.id, inInbox(account) != shown else { return true }
        inboxChoices[id] = shown
        inboxSaves += 1
        for name in views.keys where name.hasPrefix("@inboxes|") {
            if shown { views[name] = nil } else { views[name]?.removeRows(from: id) }
        }
        if !shown, scope == "@inboxes" { mailboxData?.removeRows(from: id) }
        // One at a time, so the last tap wins.
        let previous = lastInboxSave
        let save = Task {
            _ = await previous?.value
            do {
                try await client.performCommand(["ShowInInbox": ["account": id, "shown": shown]])
                guard self.client === client else { return true }
                if let at = directory?.accounts?.firstIndex(where: { $0.info?.id == id }) { directory?.accounts?[at].inInbox = shown }
                return true
            } catch {
                if self.client === client { handleUnauthorized(error) }
                return false
            }
        }
        lastInboxSave = save
        let saved = await save.value
        guard self.client === client else { return true }
        inboxSaves -= 1
        if inboxSaves == 0 {
            // Keep the choice on screen until an answer that already includes it arrives.
            try? await loadSnapshot()
            if inboxSaves == 0 { inboxChoices = [:] }
            await loadOtherTabs()
        }
        return saved
    }

    var enteringCredentials = false
    private(set) var screen: AppScreen = .loading
    private(set) var serverAddress: String
    private(set) var serverInfo: ServerInfo?
    private(set) var directory: DirectoryData?
    private var mailboxData: ViewData?
    private var pendingActions: [MailKey: [MessageAction]] = [:]
    @ObservationIgnored private var actionTasks: [MailKey: Task<Bool, Never>] = [:]
    private var searchResults: ViewData?
    private var searchTask: Task<Void, Never>?
    private(set) var searchFailure: MailSearchFailure?
    var searchText = "" {
        didSet {
            guard searchText.nonEmpty != oldValue.nonEmpty else { return }
            searchResults = nil
            search(debounce: true)
        }
    }
    private(set) var draftRows: [DraftRow] = []
    private(set) var reader: ReaderWithBodies?
    private(set) var readerKey: MailKey?
    private(set) var readerError = ""
    private(set) var loadingReader = false
    private(set) var compose: ComposeDraft?
    private var interruptedDraft: ComposeDraft?
    private(set) var isLoading = false
    private(set) var isRefreshing = false
    private(set) var errorMessage = ""
    private(set) var notice: MailNotice?
    private(set) var scope = "@inboxes"
    private(set) var tab: String?
    /// Every inbox shares this filter. It stays on until someone turns it off, also after a restart.
    private(set) var unreadOnly: Bool
    /// A message that left the composer and can still come back, on its way out or into the bin.
    private(set) var leaving: LeavingDraft?
    @ObservationIgnored private var leavingTimer: Task<Void, Never>?
    @ObservationIgnored private var held: (keys: [MailKey], action: MessageAction)?
    @ObservationIgnored private var heldTimer: Task<Void, Never>?
    @ObservationIgnored private var noticeTimer: Task<Void, Never>?
    @ObservationIgnored private var refreshTimer: Task<Void, Never>?
    @ObservationIgnored private var lastWrite = Date.distantPast
    @ObservationIgnored private var lastRefresh = Date.distantPast
    // Lists and messages already on this device. Nothing here is written to disk.
    private var views: [String: ViewData] = [:]
    @ObservationIgnored private var readers: [MailKey: ReaderWithBodies] = [:]
    @ObservationIgnored private var readerOrder: [MailKey] = []
    static let undoWindow = 5.0

    private var endpoint: ServerEndpoint?
    private var client: MailClient?
    private let keychain = SessionKeychain()
    private var didStart = false
    private var viewGeneration = 0
    private var readerGeneration = 0
    private var viewEpoch = 0
    private var revision = 0

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        groups = defaults.dictionary(forKey: "mailboxGroups") as? [String: String] ?? [:]
        unreadOnly = defaults.bool(forKey: "unreadOnly")
        serverAddress = ServerEndpoint.defaultOrigin
    }

    var accounts: [AccountEntry] { (directory?.accounts ?? []).filter { $0.id != removing } }
    var canCompose: Bool { accounts.contains(where: \.canDraft) }
    var readerMessages: [ReaderMessage] { reader?.page?.messages ?? [] }
    var showingSearch: Bool { searchText.nonEmpty != nil }
    var listIsLoading: Bool { showingSearch ? searchTask != nil : isLoading }
    // The list and the reader use the same order, including results from other inboxes.
    var clock: ViewClock? { mailboxData?.clock }
    var viewData: ViewData? {
        var data = showingSearch ? searchResults : mailboxData
        for (key, actions) in pendingActions {
            for action in actions {
                data?.apply(action, to: key, starredOnly: !showingSearch && scope == "@starred")
            }
        }
        if let removing { data?.removeRows(from: removing) }
        return data
    }

    // MARK: Notices

    func show(_ text: String, button: String? = nil, for seconds: Double = 4, run: (@MainActor () -> Void)? = nil) {
        let next = MailNotice(text: text, button: button, run: run)
        notice = next
        noticeTimer?.cancel()
        noticeTimer = Task {
            try? await Task.sleep(for: .seconds(seconds))
            if !Task.isCancelled, notice?.id == next.id { notice = nil }
        }
    }

    func dismissNotice() { notice = nil }
    func dismissError() { errorMessage = "" }

    // MARK: Undo

    /// The rows leave at once. The provider hears about it when the Undo window closes.
    func applyWithUndo(_ action: MessageAction, to keys: [MailKey], undone: @escaping @MainActor () -> Void = {}) {
        commitHeld()
        guard !keys.isEmpty else { return }
        for key in keys { pendingActions[key, default: []].append(action) }
        held = (keys, action)
        show(action.finished(keys.count), button: "Undo", for: Self.undoWindow) { [weak self] in
            self?.undoHeld()
            undone()
        }
        heldTimer = Task {
            try? await Task.sleep(for: .seconds(Self.undoWindow))
            if !Task.isCancelled { commitHeld() }
        }
    }

    private func undoHeld() {
        guard let held else { return }
        self.held = nil
        heldTimer?.cancel()
        for key in held.keys {
            pendingActions[key]?.removeLast()
            if pendingActions[key]?.isEmpty == true { pendingActions[key] = nil }
        }
        notice = nil
    }

    func commitHeld() {
        guard let held else { return }
        self.held = nil
        heldTimer?.cancel()
        for key in held.keys { enqueue(key: key, action: held.action, queued: true) }
    }

    /// An account someone just removed. The server still has it until Undo is gone.
    private var removing: String?
    @ObservationIgnored private var removingTimer: Task<Void, Never>?

    func removeWithUndo(_ account: AccountEntry) {
        commitRemoval()
        guard let id = account.info?.id else { return }
        let showing = inboxID(of: account) == scope
        removing = id
        if showing { Task { await selectScope("@inboxes") } }
        show("\(account.address) removed", button: "Undo", for: Self.undoWindow) { [weak self] in
            self?.removingTimer?.cancel()
            self?.removing = nil
            self?.notice = nil
        }
        removingTimer = Task {
            try? await Task.sleep(for: .seconds(Self.undoWindow))
            if !Task.isCancelled { commitRemoval() }
        }
    }

    @discardableResult
    private func commitRemoval() -> Task<Void, Never>? {
        guard let id = removing, removingTimer != nil else { return nil }
        removingTimer?.cancel()
        removingTimer = nil
        return Task {
            do {
                try await withClient { try await $0.performCommand(["RemoveAccount": ["account": id]]) }
                views = [:]
                try? await loadSnapshot()
            } catch is CancellationError {
            } catch { show("Couldn’t remove the account. \(error.localizedDescription)", for: 6) }
            // By now the server no longer lists it, or it comes back.
            if removing == id, removingTimer == nil { removing = nil }
        }
    }

    var ownerName: String { directory?.name ?? "" }

    /// Goes next to the address on everything that is sent.
    func setOwnerName(_ name: String) async throws {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard name != ownerName else { return }
        try await withClient { try await $0.performCommand(["SetName": ["name": name]]) }
        directory?.name = name
    }

    @ObservationIgnored private var learning: Task<Void, Never>?
    @ObservationIgnored private var movedMore = false

    /// After a move, the server rewrites its sorting rules so similar mail goes the same way. Says what it learned.
    private func learnSorting() {
        guard learning == nil else { return movedMore = true }
        learning = Task {
            defer { learning = nil }
            repeat {
                movedMore = false
                // Several moves can become several lessons.
                while let client, let answer = try? await client.command(["LearnSorting": NSNull()], as: LearnedResponse.self),
                      self.client === client, let note = answer.lesson?.note {
                    // Never push out a notice that still offers Undo.
                    while notice?.button != nil { try? await Task.sleep(for: .milliseconds(400)) }
                    show(note, for: 6)
                }
            } while movedMore
        }
    }

    /// The rules the sorter goes by. “undo” takes back the last lesson and “reset” all of them.
    func sortingRules(_ action: String = "read") async throws -> SortingRules {
        try await withClient { try await $0.command(["SortingRules": ["action": action]], as: SortingRulesResponse.self).rules }
    }

    /// Finish everything still waiting on an Undo before iOS suspends the app.
    func flush() async {
        commitHeld()
        await commitRemoval()?.value
        await finishLeaving()
        for task in actionTasks.values { _ = await task.value }
    }

    // MARK: Live updates

    /// Refresh as soon as the server has news. The caller cancels this when the app leaves the screen.
    func listen() async {
        var pause = 2.0
        while !Task.isCancelled, screen == .mail, let socket = client?.openUpdates() {
            let opened = Date.now
            await withTaskCancellationHandler {
                while let message = try? await socket.receive() {
                    if case let .string(text) = message, text.contains("refresh_required") { refreshSoon() }
                }
            } onCancel: { socket.cancel(with: .goingAway, reason: nil) }
            pause = Date.now.timeIntervalSince(opened) > 30 ? 2 : min(pause * 2, 60)
            try? await Task.sleep(for: .seconds(pause))
        }
    }

    // Several changes arrive together, and most follow an action this device already shows.
    private func refreshSoon() {
        refreshTimer?.cancel()
        refreshTimer = Task {
            let wait = max(0.6, 4 - Date.now.timeIntervalSince(lastWrite), 3 - Date.now.timeIntervalSince(lastRefresh))
            try? await Task.sleep(for: .seconds(wait))
            if !Task.isCancelled, compose == nil { Task { await refresh() } }
        }
    }

    func start() async {
        guard !didStart else { return }
        didStart = true
        do {
            let configured = try ServerEndpoint(serverAddress)
            endpoint = configured
            serverAddress = configured.origin
            let savedCookie = try keychain.load(origin: configured.origin)
            client = MailClient(endpoint: configured, cookie: savedCookie)
            guard savedCookie != nil else {
                screen = .signIn
                return
            }
            screen = .mail
            await bootstrap()
        } catch {
            errorMessage = error.localizedDescription
            screen = .signIn
        }
    }

    func signInWithPasskey() async {
        guard let client, !isLoading else { return }
        isLoading = true
        errorMessage = ""
        defer { isLoading = false }
        do {
            let authenticator = PasskeyAuthenticator(window: try PasskeyAuthenticator.activeWindow())
            let result = try await authenticator.authenticate()
            try await client.exchange(code: result.code, verifier: result.verifier)
            serverInfo = try await client.fetchInfo()
            screen = .mail
            try await loadSnapshot()
        } catch is CancellationError {
            return
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
            return
        } catch {
            handle(error)
        }
    }

    #if os(iOS)
    func signInWithNativePasskey() async {
        guard let client, !isLoading else { return }
        isLoading = true
        errorMessage = ""
        defer { isLoading = false }
        do {
            let options = try await client.authenticationOptions()
            guard let challenge = Data(base64URL: options.challenge) else {
                throw MailClientError.invalidResponse
            }
            let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(
                relyingPartyIdentifier: "pigeon.karstenpalmer.com"
            )
            let request = provider.createCredentialAssertionRequest(challenge: challenge)
            request.userVerificationPreference = .required
            request.prf = .inputValues(.saltInput1(Data("Pigeon mail vault v1".utf8)))

            let authenticator = PlatformPasskey(window: try PasskeyAuthenticator.activeWindow())
            let authorization = try await authenticator.perform(request)
            guard let assertion = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion,
                  let first = assertion.prf?.first else {
                throw MailClientError.missingVaultPRF
            }
            let prfBytes = first.withUnsafeBytes { Data($0) }
            guard prfBytes.count == 32 else { throw MailClientError.missingVaultPRF }
            let vault = Data(SHA256.hash(data: prfBytes)).base64URL
            let response: [String: Any] = [
                "id": assertion.credentialID.base64URL,
                "rawId": assertion.credentialID.base64URL,
                "response": [
                    "authenticatorData": assertion.rawAuthenticatorData.base64URL,
                    "clientDataJSON": assertion.rawClientDataJSON.base64URL,
                    "signature": assertion.signature.base64URL,
                    "userHandle": assertion.userID.isEmpty ? NSNull() : assertion.userID.base64URL as Any,
                ],
                "type": "public-key",
                "clientExtensionResults": [String: Any](),
            ]
            try await client.verifyAuthentication(response: response, vault: vault)
            serverInfo = try await client.fetchInfo()
            screen = .mail
            try await loadSnapshot()
        } catch is CancellationError {
            return
        } catch let error as ASAuthorizationError where error.code == .canceled {
            return
        } catch is ASAuthorizationError {
            errorMessage = "This device couldn’t open your passkey. Try again or use the browser."
        } catch {
            handle(error)
        }
    }

    #endif

    private func withClient<T>(_ action: (MailClient) async throws -> T) async throws -> T {
        guard let client else { throw MailClientError.unauthorized }
        do {
            let result = try await action(client)
            guard self.client === client else { throw CancellationError() }
            return result
        } catch {
            if self.client === client { handleUnauthorized(error) }
            throw error
        }
    }

    /// Returns true if the address was already there and only its app password is new.
    @discardableResult
    func addAccount(provider: String, address: String, password: String, alias: String? = nil) async throws -> Bool {
        let updated = try await withClient {
            try await $0.addAccount(provider: provider, address: address, password: password, alias: alias)
        }
        await refresh()
        return updated
    }

    func trackedMail() async throws -> [TrackedMessage] {
        try await withClient { try await $0.trackedMail() }
    }

    func stopTracking(id: String) async throws {
        try await withClient { try await $0.stopTracking(id: id) }
    }

    func categoryHistory(action: String, since: String? = nil, id: String? = nil) async throws -> CategoryHistoryStatus {
        try await withClient { try await $0.categoryHistory(action: action, since: since, id: id) }
    }

    func senderIconData(path: String) async -> Data? {
        guard let client else { return nil }
        let data = await client.senderIconData(path: path)
        return self.client === client ? data : nil
    }

    func signOut() async {
        guard let client else { return }
        do {
            let revoked = try await client.logout()
            resetSession()
            if !revoked { errorMessage = "Signed out on this device. The server could not confirm sign-out." }
        } catch { errorMessage = error.localizedDescription }
    }

    private func resetSession(expired: Bool = false) {
        if !expired {
            interruptedDraft = nil
        } else if let compose, compose.hasChanges || compose.saving != nil {
            interruptedDraft = compose
        }
        viewGeneration += 1
        scope = "@inboxes"
        tab = nil
        revision = 0
        pendingActions = [:]
        actionTasks = [:]
        isLoading = false
        loadingReader = false
        readerError = ""
        client = endpoint.map { MailClient(endpoint: $0) }
        held = nil
        leaving = nil
        removing = nil
        [heldTimer, leavingTimer, refreshTimer, removingTimer].forEach { $0?.cancel() }
        removingTimer = nil
        views = [:]
        readers = [:]
        readerOrder = []
        names = [:]
        inboxChoices = [:]
        inboxSaves = 0
        lastInboxSave = nil
        unreadOnly = defaults.bool(forKey: "unreadOnly")
        serverInfo = nil
        directory = nil
        searchText = ""
        mailboxData = nil
        draftRows = []
        reader = nil
        readerKey = nil
        compose = nil
        screen = .signIn
        errorMessage = ""
        notice = nil
    }

    /// The timer is a fallback. Skip it when the live connection already did the work.
    func refreshIfStale() async {
        if Date.now.timeIntervalSince(lastRefresh) > 50 { await refresh() }
    }

    func refresh(force: Bool = false) async {
        guard screen == .mail, let client, !isRefreshing, !isLoading || force else { return }
        isRefreshing = true
        lastRefresh = .now
        defer { isRefreshing = false }
        do {
            if force {
                try await client.performCommand(["CheckNow": NSNull()])
                guard self.client === client else { return }
            }
            if showingSearch, searchTask == nil || force { search() }
            try await loadSnapshot()
        } catch {
            if self.client === client { handle(error) }
        }
        await searchTask?.value
    }

    func selectScope(_ newScope: String) async {
        searchText = ""
        guard newScope != scope else { return }
        remember()
        scope = newScope
        // Starred opens in full. Most of it is read, and the filter would hide it.
        unreadOnly = isInboxScope && defaults.bool(forKey: "unreadOnly")
        // Every inbox opens on Primary. Show what this device already has while the rest loads.
        mailboxData = cached("primary") ?? cached(nil)
        tab = mailboxData?.activeTab
        await loadView()
        if isDraftsScope { await loadDraftRows() }
        guard scope == newScope else { return }
        await loadOtherTabs()
    }

    func selectTab(_ newTab: String) async {
        guard newTab != tab else { return }
        remember()
        tab = newTab
        showCached()
        await loadView()
    }

    func toggleUnreadOnly() async {
        remember()
        unreadOnly.toggle()
        if isInboxScope { defaults.set(unreadOnly, forKey: "unreadOnly") }
        // The full list on screen is newer than any unread list from the last time this was on.
        if unreadOnly { views = views.filter { !$0.key.hasSuffix("|true") } }
        showCached()
        await loadView()
        await loadOtherTabs()
    }

    private func viewKey(_ tab: String?, unread: Bool) -> String { "\(scope)|\(tab ?? "")|\(unread)" }

    private func remember() {
        if mailboxData?.rows != nil { views[viewKey(tab, unread: unreadOnly)] = mailboxData }
    }

    /// What this device already has for a tab. Mail read since then has left the unread list,
    /// and a full list knows some of the unread mail too.
    private func cached(_ tab: String?) -> ViewData? {
        let full = views[viewKey(tab, unread: false)]
        return unreadOnly ? (views[viewKey(tab, unread: true)] ?? full)?.unreadRows() : full
    }

    // A tab opens on what this device already has. A new tab keeps the counts and starts empty.
    private func showCached() {
        if var known = cached(tab) {
            known.tabs = mailboxData?.tabs ?? known.tabs
            mailboxData = known
        } else {
            mailboxData?.rows = nil
            mailboxData?.next = nil
        }
    }

    func loadMore() async {
        guard let cursor = viewData?.next, !listIsLoading else { return }
        if showingSearch {
            search(after: cursor)
            await searchTask?.value
        } else {
            await loadView(after: cursor)
        }
    }

    func search(after cursor: String? = nil, debounce: Bool = false) {
        searchTask?.cancel()
        searchTask = nil
        searchFailure = nil
        guard let text = searchText.nonEmpty, screen == .mail else { return }
        // SearchMail truncates text after 512 UTF-16 code units.
        guard text.utf16.count <= 512 else {
            searchFailure = .tooLong
            return
        }
        searchTask = Task {
            defer { if !Task.isCancelled { searchTask = nil } }
            do {
                if debounce { try await Task.sleep(for: .milliseconds(300)) }
                try Task.checkCancellation()
                try await loadSearch(text, after: cursor)
            } catch {
                guard !Task.isCancelled else { return }
                searchFailure = .request(after: cursor)
            }
        }
    }

    private func loadSearch(_ text: String, after cursor: String?) async throws {
        let previous = searchResults?.rows ?? []
        var rows = cursor == nil ? [] : previous
        // Refresh every loaded page without dropping the message the user is reading.
        let target = cursor == nil ? max(40, previous.count) : previous.count + 40
        var next = cursor
        var appending = cursor != nil
        var page: MailSearchResponse.Page
        while true {
            let parameters: [String: Any] = [
                "text": text, "scope": "@live", "after": next as Any? ?? NSNull(),
                "limit": min(100, target - rows.count),
            ]
            let response = try await withClient {
                try await $0.command(["SearchMail": parameters], as: MailSearchResponse.self)
            }
            try Task.checkCancellation()
            page = response.page
            // SearchMail uses offsets. Rebuild once if mail moved between page requests.
            if appending, page.revision != searchResults?.revision {
                appending = false
                rows.removeAll()
                next = nil
                continue
            }
            if cursor == nil, next == nil, page.revision == searchResults?.revision,
               page.more, previous.count > page.hits.count { return }
            next = page.more ? page.next : nil
            rows += page.hits.map { .thread($0.row) }
            if next == nil || rows.count >= target || page.hits.isEmpty { break }
        }

        // A new arrival can shift the server's offsets between pages.
        var seen = Set<String>()
        rows = rows.filter { seen.insert($0.id).inserted }
        revision = max(revision, page.revision)
        searchResults = ViewData(
            rows: rows, next: next, revision: page.revision, count: nil,
            tabs: nil, activeTab: nil, title: nil, clock: mailboxData?.clock
        )
    }

    func openReader(_ key: MailKey, reload: Bool = false) async {
        guard let client else { return }
        readerGeneration += 1
        let generation = readerGeneration
        if reload { readers[key] = nil }
        if readerKey != key || reader == nil { reader = readers[key] }
        readerKey = key
        readerError = ""
        loadingReader = reader == nil
        do {
            let loaded = try await message(key, from: client)
            guard self.client === client, generation == readerGeneration else { return }
            reader = loaded
            loadingReader = false
            // A message fetched ahead of time still says unread. The list knows better.
            let unread = row(key)?.facts?.unread ?? (loaded?.page?.messages?.contains { $0.header?.unread == true } == true)
            if unread { await submitMail(key: key, action: .read(true), opened: true) }
        } catch {
            guard self.client === client, generation == readerGeneration else { return }
            loadingReader = false
            guard !Task.isCancelled else { return }
            handle(error, reader: true)
        }
    }

    private func message(_ key: MailKey, from client: MailClient) async throws -> ReaderWithBodies? {
        if let known = readers[key] { return known }
        let response = try await client.command(
            ["ReaderWithBodies": ["key": ["account": key.account, "id": key.id], "after": NSNull(), "bodies": NSNull()]],
            as: ReaderResponse.self
        )
        guard self.client === client else { throw CancellationError() }
        if let responseKey = response.reader?.page?.key, responseKey != key { throw MailClientError.invalidResponse }
        if let pageRevision = response.reader?.page?.revision { revision = max(revision, pageRevision) }
        // A clipped message may load in full next time.
        if let loaded = response.reader, loaded.page?.messages?.contains(where: { $0.header?.clipped == true }) != true {
            readers[key] = loaded
            readerOrder.append(key)
            if readerOrder.count > 40 { readers[readerOrder.removeFirst()] = nil }
        }
        return response.reader
    }

    /// Load the next message while the person reads this one.
    func prepare(_ key: MailKey) {
        guard let client, readers[key] == nil else { return }
        Task { _ = try? await message(key, from: client) }
    }

    func row(_ key: MailKey) -> ThreadRow? {
        for case let .thread(row) in viewData?.rows ?? [] where row.key == key { return row }
        return nil
    }

    /// Loads a file of the open message to a place on the disk. `progress` goes from 0 to 1.
    func downloadAttachment(_ request: AttachmentRequest, progress: @escaping @MainActor (Double) -> Void) async throws -> URL {
        guard readerKey == request.key else { throw CancellationError() }
        guard request.part.unavailableReason == nil else { throw MailClientError.invalidResponse }
        let file = try AttachmentFile.place(for: request.part.name), size = Double(max(request.part.size ?? 1, 1))
        do {
            try await withClient {
                // The size comes from the mail provider and is a little too high.
                try await $0.download(request.part.id, of: request.key, to: file) { bytes in Task { @MainActor in progress(min(Double(bytes) / size, 1)) } }
            }
            try Task.checkCancellation()
            guard readerKey == request.key else { throw CancellationError() }
            return file
        } catch {
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
            throw error
        }
    }

    func toggleStar(_ key: MailKey, currentValue: Bool) async {
        await submitMail(key: key, action: .star(!currentValue))
    }

    @discardableResult
    func applyAction(_ action: MessageAction, to key: MailKey) async -> Bool {
        await submitMail(key: key, action: action)
    }

    private func beginDraft(account: String, mode: String, parent: String?) async throws -> DraftData {
        let response = try await withClient {
            try await $0.command(
                ["BeginDraft": ["from": NSNull(), "account": account, "mode": mode, "parent": parent.map { $0 as Any } ?? NSNull()]],
                as: DraftResponse.self
            )
        }
        guard let draft = response.draft, draft.account == account else { throw MailClientError.invalidResponse }
        return draft
    }

    func startDraft(mode: String = "New", account requestedAccount: String? = nil, parent: String? = nil) async {
        guard let client, compose == nil else { return }
        guard let account = requestedAccount ?? defaultDraftAccount else {
            errorMessage = "No account can save drafts. Add an account to continue."
            return
        }
        if mode == "New", let entry = accounts.first(where: { $0.info?.id == account }) {
            compose = ComposeDraft(newFrom: entry.address, account: account)
            errorMessage = ""
            return
        }
        do {
            let draft = try await beginDraft(account: account, mode: mode, parent: parent)
            guard self.client === client, compose == nil else { return }
            compose = ComposeDraft(draft)
            errorMessage = ""
        } catch {
            if self.client === client { handle(error) }
        }
    }

    func openDraft(_ row: DraftRow) async {
        guard let client, compose == nil else { return }
        do {
            let response = try await client.command(["GetDraft": row.id], as: DraftResponse.self)
            guard let draft = response.draft, draft.account == row.account, draft.id == row.id else {
                throw MailClientError.invalidResponse
            }
            guard self.client === client, compose == nil else { return }
            compose = ComposeDraft(draft, restoring: true)
        } catch {
            if self.client === client { handle(error) }
        }
    }

    private func save(_ draft: ComposeDraft) async -> Bool {
        await draft.save(using: { data, fields in
            guard self.compose === draft else { throw CancellationError() }
            let payload = self.savePayload(for: data, fields: fields)
            return try await self.withClient {
                try await $0.command(["SaveDraft": payload], as: SaveDraftResponse.self)
            }
        }, creating: { account in
            try await self.beginDraft(account: account, mode: "New", parent: nil)
        }, accounts: accounts)
    }

    /// A whole email from a few words. The server adds the message it answers.
    func write(_ wish: String, for draft: ComposeDraft) async throws -> WrittenDraft {
        let fields = draft.fields
        let command: [String: Any] = ["WriteDraft": [
            "id": draft.isLocal ? NSNull() : draft.data.id as Any, "account": draft.data.account, "mode": draft.data.mode ?? "New",
            "subject": fields.subject, "body": fields.body, "instruction": wish,
            "readers": RecipientList.parse(fields.to).compactMap { names[$0.lowercased()] },
        ]]
        return try await withClient { try await $0.command(command, as: WrittenDraftResponse.self).draft }
    }

    func saveCompose(_ draft: ComposeDraft, automatically: Bool = false) async {
        guard compose === draft, draft.action == nil else { return }
        if await save(draft), !automatically, compose === draft, !draft.hasChanges {
            show("Draft saved")
        }
    }

    func closeCompose() async {
        if let compose { await finishCompose(compose, action: .close) }
    }

    func closeWithoutSaving(_ draft: ComposeDraft) {
        guard compose === draft, draft.action == nil, draft.saving == nil else { return }
        compose = nil
    }

    private func sendProblem(_ draft: ComposeDraft) -> String? {
        let account = draft.data.mode == "New"
            ? ComposeDraft.sendableOwner(of: draft.fields.from, in: accounts) ?? draft.data.account
            : draft.data.account
        guard accounts.first(where: { $0.info?.id == account })?.rights?.canSend == true else {
            return "Set up sending for this account, then try again."
        }
        return RecipientList.parse(draft.fields.to).isEmpty ? "Add at least one recipient in To." : nil
    }

    private func deliver(_ draft: ComposeDraft, with client: MailClient) async throws {
        let version = ["id": draft.data.id, "revision": draft.data.revision] as [String: Any]
        let response = try await client.command(["SendDraft": version], as: SubmissionResponse.self)
        guard let submission = response.submission else { throw MailClientError.invalidResponse }
        guard self.client === client else { throw CancellationError() }
        switch submission.state {
        case "sent": show(draft.fields.trackOpens ? "Sent. The first open will show in Tracked." : "Sent")
        case "failed": show("Couldn’t send this message. Check your provider’s Sent folder before you try again.")
        default: show("Message queued")
        }
    }

    /// Save, close the composer, then wait. Nothing leaves while Undo is on screen.
    func sendWithUndo(_ draft: ComposeDraft) async {
        guard let client, compose === draft, draft.action == nil else { return }
        if let problem = sendProblem(draft) {
            draft.error = problem
            return
        }
        draft.action = .send
        defer { draft.action = nil }
        guard await save(draft), !draft.hasChanges, self.client === client, compose === draft else { return }
        await finishLeaving()   // An earlier message goes first.
        guard self.client === client, compose === draft else { return }
        leave(with: draft, sending: true)
    }

    /// The composer closes at once. The draft is gone only after the Undo window.
    func discardWithUndo(_ draft: ComposeDraft) async {
        guard compose === draft, draft.action == nil else { return }
        if draft.isLocal && !draft.hasChanges { return compose = nil }
        draft.action = .discard
        defer { draft.action = nil }
        _ = await draft.saving?.value
        await finishLeaving()
        guard compose === draft else { return }
        leave(with: draft, sending: false)
    }

    private func leave(with draft: ComposeDraft, sending: Bool) {
        compose = nil
        leaving = LeavingDraft(draft: draft, sending: sending)
        show(sending ? "Sending…" : "Draft discarded", button: "Undo", for: Self.undoWindow) { [weak self] in self?.bringBack() }
        leavingTimer = Task {
            try? await Task.sleep(for: .seconds(Self.undoWindow))
            guard !Task.isCancelled else { return }
            leavingTimer = nil   // Finishing must not cancel the task it runs in.
            await finishLeaving()
        }
    }

    private func bringBack() {
        guard let draft = leaving?.draft else { return }
        leavingTimer?.cancel()
        leaving = nil
        notice = nil
        // Never replace a message the person is writing now.
        if compose == nil { compose = draft } else { show("Kept in Drafts") }
    }

    private func finishLeaving() async {
        guard let client, let leaving else { return }
        let draft = leaving.draft
        leavingTimer?.cancel()
        self.leaving = nil
        guard leaving.sending else {
            if !draft.isLocal {
                try? await client.performCommand(["DiscardDraft": ["id": draft.data.id, "revision": draft.data.revision]])
                await loadDraftRows()
            }
            return
        }
        do {
            try await deliver(draft, with: client)
            await refresh()
        } catch {
            guard self.client === client, !handleUnauthorized(error) else { return }
            draft.error = error.localizedDescription
            if compose == nil { compose = draft } else {
                show("Couldn’t send “\(draft.fields.subject.nonEmpty ?? "No subject")”. It’s in Drafts.", for: 8)
            }
        }
    }

    func finishCompose(_ draft: ComposeDraft, action: ComposeDraft.Action) async {
        guard let client, compose === draft, draft.action == nil else { return }
        if action == .send, let problem = sendProblem(draft) {
            draft.error = problem
            return
        }
        // Closing a draft nobody edited leaves nothing behind, and must work without a connection.
        if action == .close, draft.isFresh, !draft.hasChanges, draft.saving == nil {
            compose = nil
            guard !draft.isLocal else { return }
            try? await client.performCommand(["DiscardDraft": ["id": draft.data.id, "revision": draft.data.revision]])
            return await loadDraftRows()
        }

        draft.action = action
        defer { draft.action = nil }
        let selected = draft.fields
        if action == .close || action == .send {
            guard await save(draft), !draft.hasChanges else { return }
        } else if let saving = draft.saving {
            _ = await saving.value
        }
        guard self.client === client, compose === draft, draft.fields == selected else { return }

        let version = ["id": draft.data.id, "revision": draft.data.revision] as [String: Any]
        do {
            switch action {
            case .close:
                compose = nil
                show("Saved in Drafts")
                await loadDraftRows()
            case .discard:
                if !draft.isLocal { try await client.performCommand(["DiscardDraft": version]) }
                guard self.client === client, compose === draft else { return }
                compose = nil
                show("Draft discarded")
                if !draft.isLocal { await loadDraftRows() }
            case .send:
                try await deliver(draft, with: client)
                guard compose === draft else { return }
                compose = nil
                await refresh()
            case .copy:
                guard draft.data.attachments?.isEmpty != false else { return }
                let data = try await beginDraft(account: draft.data.account, mode: "New", parent: nil)
                guard self.client === client, compose === draft else { return }
                try draft.moveEdits(to: data)
                if await save(draft), compose === draft { show("Draft saved as a new message") }
            }
        } catch {
            guard self.client === client, compose === draft else { return }
            draft.error = error.localizedDescription
            handleUnauthorized(error)
        }
    }

    /// Inboxes have categories and share the unread filter.
    var isInboxScope: Bool { scope != "@starred" && !isDraftsScope }

    var isDraftsScope: Bool {
        scope == "@drafts" || directory?.boxes?.contains(where: { $0.id == scope && $0.role == "drafts" }) == true
    }

    func draftsForCurrentScope() -> [DraftRow] {
        let rows = draftRows.filter { $0.id != leaving?.draft.data.id }
        guard let box = directory?.boxes?.first(where: { $0.id == scope }), let account = box.account else {
            return rows
        }
        return rows.filter { $0.account == account }
    }

    func discardDraft(_ row: DraftRow) async {
        guard let client else { return }
        do {
            try await client.performCommand(["DiscardDraft": ["id": row.id, "revision": row.revision]])
            guard self.client === client else { return }
            draftRows.removeAll { $0.id == row.id }
            show("Draft discarded")
        } catch { if self.client === client { handle(error) } }
    }

    // MARK: Accounts and people

    func accounts(in group: MailboxGroup) -> [AccountEntry] {
        accounts.filter { self.group(for: $0) == group }
    }

    /// The shortest name that still says which account: “team”, not “team@northstar.com”.
    func shortName(of account: AccountEntry) -> String {
        func local(_ entry: AccountEntry) -> String { entry.address.split(separator: "@").first.map(String.init) ?? "" }
        let name = local(account)
        return name.isEmpty || accounts.filter({ local($0).caseInsensitiveCompare(name) == .orderedSame }).count > 1 ? account.label : name
    }

    func unread(in account: AccountEntry) -> Int {
        directory?.boxes?.first { $0.account == account.info?.id && $0.role == "inbox" }?.count?.unread ?? 0
    }

    func inboxID(of account: AccountEntry) -> String? {
        directory?.boxes?.first { $0.account == account.info?.id && $0.role == "inbox" }?.id
    }

    /// Names for addresses seen while reading or writing, so a chip can say “Ada” instead of an address.
    private(set) var names: [String: String] = [:]

    func remember(_ person: MailAddress) {
        if let name = person.name?.nonEmpty, let address = person.address?.lowercased() { names[address] = name }
    }

    /// People already in this mail, best match first. The server searches everything it has synced.
    func people(matching text: String) async -> [MailAddress] {
        guard let query = text.nonEmpty?.lowercased(), query.count > 1 else { return [] }
        let response = try? await withClient {
            try await $0.command(["SearchMail": ["text": query, "scope": "@live", "after": NSNull(), "limit": 60]],
                                 as: MailSearchResponse.self)
        }
        return Self.people(in: response?.page.hits.map(\.row) ?? [], matching: query)
    }

    nonisolated static func people(in rows: [ThreadRow], matching query: String) -> [MailAddress] {
        var seen = Set<String>()
        let found = rows.compactMap { row -> MailAddress? in
            guard let address = row.facts?.senderAddress?.nonEmpty, RecipientDraft.isAddress(address) else { return nil }
            let name = row.facts?.sender?.nonEmpty
            guard address.lowercased().contains(query) || name?.lowercased().contains(query) == true else { return nil }
            // Nobody reads mail sent to these.
            guard !address.lowercased().contains(/^(?:no-?_?\.?reply|do-?not-?reply|bounces?|mailer-daemon|notifications?|alerts?)\b/) else { return nil }
            return seen.insert(address.lowercased()).inserted ? MailAddress(name: name, address: address) : nil
        }
        func starts(_ person: MailAddress) -> Bool {
            person.address?.lowercased().hasPrefix(query) == true ||
                person.name?.lowercased().split(separator: " ").contains { $0.hasPrefix(query) } == true
        }
        return Array((found.filter(starts) + found.filter { !starts($0) }).prefix(5))
    }

    func title(for scope: String) -> String {
        switch scope {
        case "@inboxes": return "Inbox"
        case "@starred": return "Starred"
        case "@drafts": return "Drafts"
        default:
            if let group = MailboxGroup(scope: scope) { return group.rawValue }
            if let box = directory?.boxes?.first(where: { $0.id == scope }) {
                if box.role == "inbox", let account = accounts.first(where: { $0.id == box.account }) {
                    return account.address.nonEmpty ?? box.title
                }
                return box.title
            }
            if let box = directory?.unified?.first(where: { $0.id == scope }) { return box.title }
            return mailboxData?.title ?? "Mail"
        }
    }

    func isStarred(_ key: MailKey) -> Bool {
        for row in viewData?.rows ?? [] {
            if case let .thread(thread) = row, thread.key == key { return thread.facts?.starred ?? false }
        }
        return false
    }

    private var defaultDraftAccount: String? {
        if let account = directory?.boxes?.first(where: { $0.id == scope })?.account,
           accounts.contains(where: { $0.info?.id == account && $0.canDraft }) { return account }
        if let group = MailboxGroup(scope: scope), let account = accounts(in: group).first(where: \.canDraft) { return account.info?.id }
        return (inboxAccounts.first(where: \.canDraft) ?? accounts.first(where: \.canDraft))?.info?.id
    }

    private func bootstrap() async {
        guard let client else { return }
        do {
            async let info = client.fetchInfo()
            try await loadSnapshot()
            serverInfo = try await info
            lastRefresh = .now
            await loadOtherTabs()
            // The newest unread mail is the likeliest to be opened next.
            let next = (mailboxData?.rows ?? []).compactMap { row -> MailKey? in
                if case let .thread(thread) = row, thread.facts?.unread == true { thread.key } else { nil }
            }
            next.prefix(3).forEach(prepare)
        } catch { handle(error) }
    }

    /// Filters should open without a wait, so fetch the first page of each one early.
    private func loadOtherTabs() async {
        guard let client else { return }
        let generation = viewGeneration, unread = unreadOnly
        for other in (mailboxData?.tabs ?? []).map(\.id) where other != tab && views[viewKey(other, unread: unread)] == nil {
            let command = viewCommand(scope: scope, tab: other, unread: unread, after: nil)
            guard let page = try? await client.command(command, as: ViewResponse.self).view,
                  self.client === client, generation == viewGeneration else { return }
            views[viewKey(other, unread: unread)] = page
        }
    }

    private func loadSnapshot() async throws {
        guard let client else { return }
        viewGeneration += 1
        viewEpoch += 1
        let generation = viewGeneration
        isLoading = true
        defer { if generation == viewGeneration { isLoading = false } }
        // Ask for everything at once. The list should not wait for the account directory.
        let directoryTask = Task { try await client.command("Directory", as: DirectoryResponse.self).directory }
        let draftsTask = Task {
            try await client.command(["DraftRows": ["account": NSNull(), "limit": 200]], as: DraftRowsResponse.self).rows
        }
        let listTask = Task { try await loadRows(from: client, generation: generation) }
        do {
            // A periodic refresh must not replace a long, scrolled inbox with only page one.
            let view = try await listTask.value
            guard self.client === client else { return }
            if generation == viewGeneration {
                mailboxData = view
                if let viewRevision = view?.revision { revision = max(revision, viewRevision) }
                tab = view?.activeTab
                remember()
            }
            let latest = try await directoryTask.value
            guard self.client === client else { return }
            directory = latest
            if let directoryRevision = latest?.revision { revision = max(revision, directoryRevision) }
            if compose == nil, let resumed = interruptedDraft?.resume(in: accounts) {
                compose = resumed
                self.interruptedDraft = nil
            }
            let drafts = try await draftsTask.value
            guard self.client === client else { return }
            draftRows = drafts ?? []
            errorMessage = ""
        } catch {
            directoryTask.cancel()
            draftsTask.cancel()
            throw error
        }
    }

    private func loadRows(from client: MailClient, generation: Int) async throws -> ViewData? {
        let target = max(40, mailboxData?.rows?.count ?? 0)
        var view = try await client.command(viewCommand(after: nil, limit: min(target, 100)), as: ViewResponse.self).view
        while let cursor = view?.next, (view?.rows?.count ?? 0) < target {
            guard self.client === client, generation == viewGeneration else { return view }
            let page = try await client.command(viewCommand(after: cursor, limit: min(100, target - (view?.rows?.count ?? 0))), as: ViewResponse.self)
            guard let more = page.view else { throw MailClientError.invalidResponse }
            view?.appendPage(more)
        }
        return view
    }

    private func loadView(after cursor: String? = nil) async {
        guard let client else { return }
        viewGeneration += 1
        if cursor == nil { viewEpoch += 1 }
        let generation = viewGeneration
        isLoading = true
        defer { if generation == viewGeneration { isLoading = false } }
        do {
            let page = cursor == nil ? try await loadRows(from: client, generation: generation)
                : try await client.command(viewCommand(after: cursor), as: ViewResponse.self).view
            guard self.client === client, generation == viewGeneration, let incoming = page else { return }
            if let incomingRevision = incoming.revision { revision = max(revision, incomingRevision) }
            if cursor == nil { tab = incoming.activeTab }
            if cursor != nil, var current = mailboxData {
                current.appendPage(incoming)
                mailboxData = current
            } else {
                mailboxData = incoming
            }
            remember()
            errorMessage = ""
        } catch {
            if generation == viewGeneration { handle(error) }
        }
    }

    private func loadDraftRows() async {
        guard let client else { return }
        do {
            let response = try await client.command(
                ["DraftRows": ["account": NSNull(), "limit": 200]],
                as: DraftRowsResponse.self
            )
            guard self.client === client else { return }
            draftRows = response.rows ?? []
        } catch {
            if self.client === client { handleUnauthorized(error) }
        }
    }

    private func viewCommand(after cursor: String?, limit: Int = 40) -> [String: Any] {
        viewCommand(scope: scope, tab: tab, unread: unreadOnly, after: cursor, limit: limit)
    }

    private func viewCommand(scope: String, tab: String?, unread: Bool, after cursor: String?, limit: Int = 40) -> [String: Any] {
        let routeScope: Any
        switch scope {
        case "@inboxes": routeScope = "Inboxes"
        case "@starred": routeScope = "Starred"
        default:
            if let group = MailboxGroup(scope: scope) {
                routeScope = ["Accounts": accounts(in: group).compactMap { $0.info?.id }]
            } else {
                routeScope = ["Mailbox": scope]
            }
        }
        return [
            "View": [
                "preset": "splits",
                "route": ["scope": routeScope, "stack": NSNull(), "all": false, "tab": tab as Any? ?? NSNull(),
                          "unread": unread, "more": false, "open": []],
                "epoch": viewEpoch,
                "after": cursor as Any? ?? NSNull(),
                "limit": limit,
                "at_revision": NSNull(),
            ],
        ]
    }

    @discardableResult
    private func submitMail(key: MailKey, action: MessageAction, opened: Bool = false) async -> Bool {
        if held?.keys.contains(key) == true { commitHeld() }   // Keep each message’s actions in order.
        return await enqueue(key: key, action: action, opened: opened)?.value ?? false
    }

    // `queued` means the list already shows this action.
    @discardableResult
    private func enqueue(key: MailKey, action: MessageAction, opened: Bool = false, queued: Bool = false) -> Task<Bool, Never>? {
        guard let client else { return nil }
        let previous = actionTasks[key]
        let originalScope = scope
        lastWrite = .now
        if !queued { pendingActions[key, default: []].append(action) }
        let task = Task { @MainActor in
            _ = await previous?.value
            guard self.client === client else { return false }
            defer {
                if self.client === client {
                    pendingActions[key]?.removeFirst()
                    if pendingActions[key]?.isEmpty == true {
                        pendingActions[key] = nil
                        actionTasks[key] = nil
                    }
                }
            }
            var payload: [String: Any] = [
                "key": ["account": key.account, "id": key.id],
                "scope": originalScope, "revision": revision, "action": action.command,
            ]
            if opened { payload["opened"] = true }
            do {
                let answer = try await client.command(["SubmitMail": payload], as: MailActionResult.self)
                guard self.client === client else { return false }
                if answer.changed { revision += 1 }
                mailboxData?.apply(action, to: key, starredOnly: scope == "@starred")
                searchResults?.apply(action, to: key, starredOnly: false)
                for name in views.keys { views[name]?.apply(action, to: key, starredOnly: name.hasPrefix("@starred")) }
                if case .file(let category) = action {
                    // Its new filter has to load again to show it in the right place.
                    views = views.filter { !$0.key.contains("|\(category.lowercased())|") }
                    learnSorting()
                }
                lastWrite = .now
                return true
            } catch {
                guard self.client === client else { return false }
                handle(error)
                return false
            }
        }
        actionTasks[key] = task
        return task
    }

    private func savePayload(for data: DraftData, fields: ComposeDraft.Fields) -> [String: Any] {
        var payload: [String: Any] = [
            "from": fields.from.nonEmpty.map { $0 as Any } ?? NSNull(),
            "id": data.id,
            "revision": data.revision,
            "fields": [
                "request_read_receipt": false,
                "track_opens": fields.trackOpens,
                "to": RecipientList.parse(fields.to),
                "cc": RecipientList.parse(fields.cc),
                "bcc": RecipientList.parse(fields.bcc),
                "subject": fields.subject,
                "body": fields.body,
            ],
        ]
        if directory?.keepDraftCopy == true {
            payload["preserve"] = [
                "account": data.account,
                "from": fields.from.nonEmpty.map { $0 as Any } ?? NSNull(),
                "files": data.attachments?.map(\.id) ?? [],
                "quote": data.quote ?? "",
            ]
        }
        return payload
    }

    private func handle(_ error: Error, reader: Bool = false) {
        if handleUnauthorized(error) { return }
        if reader { readerError = error.localizedDescription }
        else { errorMessage = error.localizedDescription }
    }

    @discardableResult
    private func handleUnauthorized(_ error: Error) -> Bool {
        guard let clientError = error as? MailClientError, case .unauthorized = clientError else { return false }
        resetSession(expired: true)
        errorMessage = interruptedDraft == nil
            ? "Your session has expired. Sign in again."
            : "Sign in again to resume your draft. Keep Pigeon open until you save your changes."
        return true
    }
}

enum MailSearchFailure {
    case tooLong
    case request(after: String?)
}

private struct MailSearchResponse: Decodable {
    struct Page: Decodable {
        struct Hit: Decodable { let row: ThreadRow }
        let revision: Int
        let hits: [Hit]
        let next: String?
        let more: Bool
    }

    let page: Page
    enum CodingKeys: String, CodingKey { case page = "SearchPage" }
}

private enum MailActionResult: Decodable {
    case changed
    case noChange

    init(from decoder: Decoder) throws {
        if let value = try? decoder.singleValueContainer().decode(String.self), value == "NoChange" {
            self = .noChange
        } else {
            let container = try decoder.container(keyedBy: ActionKey.self)
            _ = try container.decode(Int.self, forKey: .action)
            self = .changed
        }
    }

    var changed: Bool { if case .changed = self { true } else { false } }

    private enum ActionKey: String, CodingKey { case action = "Action" }
}
