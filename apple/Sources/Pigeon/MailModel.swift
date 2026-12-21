import Foundation
import AuthenticationServices
import CryptoKit
import Observation

enum MessageAction {
    case archive, trash, read(Bool), star(Bool)

    var command: Any {
        switch self {
        case .archive: "Archive"
        case .trash: "Trash"
        case .read(let value): ["Read": value]
        case .star(let value): ["Star": value]
        }
    }
}

extension ViewData {
    mutating func apply(_ action: MessageAction, to key: MailKey, starredOnly: Bool) {
        guard let index = rows?.firstIndex(where: {
            if case let .thread(row) = $0 { return row.key == key }
            return false
        }), case var .thread(row) = rows?[index] else { return }
        let before = row.facts?.unread == true
        var remove = false
        switch action {
        case .read(let read): row.facts?.unread = !read
        case .star(let star):
            row.facts?.starred = star
            remove = starredOnly && !star
        case .archive, .trash: remove = true
        }
        if remove {
            rows?.remove(at: index)
            // Pigeon uses an offset into the current result set.
            if let next, let offset = Int(next) { self.next = String(max(0, offset - 1)) }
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
    }

    enum Action { case close, discard, send, copy }

    let id: String
    private(set) var data: DraftData
    var fields: Fields
    private var saved: Fields?
    private(set) var saving: Task<Bool, Never>?
    var action: Action?
    var error = ""
    var hasChanges: Bool { fields != saved }

    init(_ draft: DraftData, restoring: Bool = false) {
        id = draft.id
        data = draft
        let initial = Fields(draft)
        saved = initial
        fields = initial
        if !restoring { fields.trackOpens = false }
    }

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
    private var groups = UserDefaults.standard.dictionary(forKey: "mailboxGroups") as? [String: String] ?? [:]

    func group(for account: AccountEntry) -> MailboxGroup {
        groups[account.id].flatMap(MailboxGroup.init(rawValue:)) ?? MailboxGroup.suggested(for: account.address)
    }

    func setGroup(_ group: MailboxGroup, for account: AccountEntry) {
        groups[account.id] = group.rawValue
        UserDefaults.standard.set(groups, forKey: "mailboxGroups")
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
    private(set) var statusMessage = ""
    private(set) var scope = "@inboxes"
    private(set) var tab: String?

    private var endpoint: ServerEndpoint?
    private var client: MailClient?
    private let keychain = SessionKeychain()
    private var didStart = false
    private var viewGeneration = 0
    private var readerGeneration = 0
    private var viewEpoch = 0
    private var revision = 0

    init() {
        serverAddress = ServerEndpoint.defaultOrigin
    }

    var accounts: [AccountEntry] { directory?.accounts ?? [] }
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
        return data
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
    @available(iOS 18.0, *)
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

    func addAccount(provider: String, address: String, password: String, alias: String? = nil) async throws {
        try await withClient {
            try await $0.addAccount(provider: provider, address: address, password: password, alias: alias)
        }
        await refresh()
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
        statusMessage = ""
    }

    func refresh(force: Bool = false) async {
        guard screen == .mail, let client, !isRefreshing, !isLoading || force else { return }
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            if force {
                try await client.performCommand(["CheckNow": NSNull()])
                guard self.client === client else { return }
            }
            if showingSearch, searchTask == nil || force { search() }
            let info = try await client.fetchInfo()
            guard self.client === client else { return }
            serverInfo = info
            try await loadSnapshot()
        } catch {
            if self.client === client { handle(error) }
        }
        await searchTask?.value
    }

    func selectScope(_ newScope: String) async {
        searchText = ""
        guard newScope != scope else { return }
        scope = newScope
        tab = nil
        mailboxData = nil
        statusMessage = ""
        await loadView()
        if isDraftsScope { await loadDraftRows() }
    }

    func selectTab(_ newTab: String) async {
        guard newTab != tab else { return }
        tab = newTab
        await loadView()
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

    func openReader(_ key: MailKey) async {
        guard let client else { return }
        readerGeneration += 1
        let generation = readerGeneration
        if readerKey != key { reader = nil }
        readerKey = key
        readerError = ""
        loadingReader = true
        do {
            let response = try await client.command(
                ["ReaderWithBodies": ["key": ["account": key.account, "id": key.id], "after": NSNull(), "bodies": NSNull()]],
                as: ReaderResponse.self
            )
            guard self.client === client, generation == readerGeneration else { return }
            if let responseKey = response.reader?.page?.key, responseKey != key {
                throw MailClientError.invalidResponse
            }
            reader = response.reader
            if let pageRevision = response.reader?.page?.revision { revision = max(revision, pageRevision) }
            loadingReader = false
            if response.reader?.page?.messages?.contains(where: { $0.header?.unread == true }) == true {
                await submitMail(key: key, action: .read(true), opened: true)
            }
        } catch {
            guard self.client === client, generation == readerGeneration else { return }
            loadingReader = false
            guard !Task.isCancelled else { return }
            handle(error, reader: true)
        }
    }

    func downloadAttachment(_ request: AttachmentRequest) async throws -> AttachmentFile {
        guard readerKey == request.key else { throw CancellationError() }
        guard request.part.unavailableReason == nil, request.message.nonEmpty != nil else {
            throw MailClientError.invalidResponse
        }
        let response = try await withClient {
            try await $0.command(["Attachment": [
                "key": ["account": request.key.account, "id": request.key.id],
                "message": request.message, "part": request.part.id,
            ]], as: AttachmentResponse.self)
        }
        try Task.checkCancellation()
        guard readerKey == request.key else { throw CancellationError() }
        return try response.file(for: request.part)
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
        }, accounts: accounts)
    }

    func saveCompose(_ draft: ComposeDraft, automatically: Bool = false) async {
        guard compose === draft, draft.action == nil else { return }
        if await save(draft), !automatically, compose === draft, !draft.hasChanges {
            statusMessage = "Draft saved"
        }
    }

    func closeCompose() async {
        if let compose { await finishCompose(compose, action: .close) }
    }

    func closeWithoutSaving(_ draft: ComposeDraft) {
        guard compose === draft, draft.action == nil, draft.saving == nil else { return }
        compose = nil
    }

    func finishCompose(_ draft: ComposeDraft, action: ComposeDraft.Action) async {
        guard let client, compose === draft, draft.action == nil else { return }
        if action == .send {
            let account = draft.data.mode == "New"
                ? ComposeDraft.sendableOwner(of: draft.fields.from, in: accounts) ?? draft.data.account
                : draft.data.account
            guard accounts.first(where: { $0.info?.id == account })?.rights?.canSend == true else {
                draft.error = "Set up sending for this account, then try again."
                return
            }
            guard !RecipientList.parse(draft.fields.to).isEmpty else {
                draft.error = "Add at least one recipient in To."
                return
            }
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
                await loadDraftRows()
            case .discard:
                try await client.performCommand(["DiscardDraft": version])
                guard self.client === client, compose === draft else { return }
                compose = nil
                statusMessage = "Draft discarded"
                await loadDraftRows()
            case .send:
                let response = try await client.command(["SendDraft": version], as: SubmissionResponse.self)
                guard self.client === client, compose === draft else { return }
                guard let submission = response.submission else { throw MailClientError.invalidResponse }
                compose = nil
                switch submission.state {
                case "sent": statusMessage = selected.trackOpens ? "Message sent. Check Tracked mail for image loads." : "Message sent"
                case "failed": statusMessage = "Could not send this message. Check the outbox."
                default: statusMessage = "Message queued"
                }
                await refresh()
            case .copy:
                guard draft.data.attachments?.isEmpty != false else { return }
                let data = try await beginDraft(account: draft.data.account, mode: "New", parent: nil)
                guard self.client === client, compose === draft else { return }
                try draft.moveEdits(to: data)
                if await save(draft), compose === draft { statusMessage = "Draft saved as a new message" }
            }
        } catch {
            guard self.client === client, compose === draft else { return }
            draft.error = error.localizedDescription
            handleUnauthorized(error)
        }
    }

    var isDraftsScope: Bool {
        scope == "@drafts" || directory?.boxes?.contains(where: { $0.id == scope && $0.role == "drafts" }) == true
    }

    func draftsForCurrentScope() -> [DraftRow] {
        guard let box = directory?.boxes?.first(where: { $0.id == scope }), let account = box.account else {
            return draftRows
        }
        return draftRows.filter { $0.account == account }
    }

    func title(for scope: String) -> String {
        switch scope {
        case "@inboxes": return "Inbox"
        case "@starred": return "Starred"
        case "@drafts": return "Drafts"
        default:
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
        return accounts.first(where: \.canDraft)?.info?.id
    }

    private func bootstrap() async {
        guard let client else { return }
        do {
            serverInfo = try await client.fetchInfo()
            screen = .mail
            try await loadSnapshot()
        } catch {
            if screen == .loading { screen = .mail }
            handle(error)
        }
    }

    private func loadSnapshot() async throws {
        guard let client else { return }
        viewGeneration += 1
        viewEpoch += 1
        let generation = viewGeneration
        isLoading = true
        defer { if generation == viewGeneration { isLoading = false } }
        let directoryResponse = try await client.command("Directory", as: DirectoryResponse.self)
        guard self.client === client else { return }
        directory = directoryResponse.directory
        if compose == nil, let resumed = interruptedDraft?.resume(in: accounts) {
            compose = resumed
            self.interruptedDraft = nil
        }
        guard generation == viewGeneration else { return }
        // A periodic refresh must not replace a long, scrolled inbox with only page one.
        let target = max(40, mailboxData?.rows?.count ?? 0)
        var view = try await client.command(viewCommand(after: nil, limit: min(target, 100)), as: ViewResponse.self).view
        while let cursor = view?.next, (view?.rows?.count ?? 0) < target {
            guard self.client === client, generation == viewGeneration else { return }
            let page = try await client.command(viewCommand(after: cursor, limit: min(100, target - (view?.rows?.count ?? 0))), as: ViewResponse.self)
            guard let more = page.view else { throw MailClientError.invalidResponse }
            view?.appendPage(more)
        }
        let draftsResponse = try await client.command(
            ["DraftRows": ["account": NSNull(), "limit": 200]],
            as: DraftRowsResponse.self
        )
        guard self.client === client, generation == viewGeneration else { return }
        mailboxData = view
        draftRows = draftsResponse.rows ?? []
        if let directoryRevision = directoryResponse.directory?.revision { revision = max(revision, directoryRevision) }
        if let viewRevision = view?.revision { revision = max(revision, viewRevision) }
        tab = view?.activeTab
        errorMessage = ""
    }

    private func loadView(after cursor: String? = nil) async {
        guard let client else { return }
        viewGeneration += 1
        if cursor == nil { viewEpoch += 1 }
        let generation = viewGeneration
        isLoading = true
        defer { if generation == viewGeneration { isLoading = false } }
        do {
            let response = try await client.command(viewCommand(after: cursor), as: ViewResponse.self)
            guard generation == viewGeneration, let incoming = response.view else { return }
            if let incomingRevision = incoming.revision { revision = max(revision, incomingRevision) }
            if cursor == nil { tab = incoming.activeTab }
            if cursor != nil, var current = mailboxData {
                current.appendPage(incoming)
                mailboxData = current
            } else {
                mailboxData = incoming
            }
            errorMessage = ""
        } catch {
            handle(error)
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
        let routeScope: Any
        switch scope {
        case "@inboxes": routeScope = "Inboxes"
        case "@starred": routeScope = "Starred"
        default: routeScope = ["Mailbox": scope]
        }
        return [
            "View": [
                "preset": "splits",
                "route": ["scope": routeScope, "stack": NSNull(), "all": false, "tab": tab as Any? ?? NSNull(), "more": false, "open": []],
                "epoch": viewEpoch,
                "after": cursor as Any? ?? NSNull(),
                "limit": limit,
                "at_revision": NSNull(),
            ],
        ]
    }

    @discardableResult
    private func submitMail(key: MailKey, action: MessageAction, opened: Bool = false) async -> Bool {
        guard let client else { return false }
        let previous = actionTasks[key]
        let originalScope = scope
        pendingActions[key, default: []].append(action)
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
                return true
            } catch {
                guard self.client === client else { return false }
                handle(error)
                return false
            }
        }
        actionTasks[key] = task
        return await task.value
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
