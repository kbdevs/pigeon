import Foundation
import AuthenticationServices
import CryptoKit
import Observation

enum AppScreen: Equatable {
    case loading
    case signIn
    case mail
}

@Observable
@MainActor
final class ComposeDraft: Identifiable {
    let id: String
    var data: DraftData
    var to: String
    var cc: String
    var bcc: String
    var subject: String
    var body: String
    var from: String
    var error = ""
    var isSaving = false
    var isSending = false

    init(_ draft: DraftData) {
        id = draft.id
        data = draft
        to = draft.fields?.to?.joined(separator: ", ") ?? ""
        cc = draft.fields?.cc?.joined(separator: ", ") ?? ""
        bcc = draft.fields?.bcc?.joined(separator: ", ") ?? ""
        subject = draft.fields?.subject ?? ""
        body = draft.fields?.body ?? ""
        from = draft.from ?? ""
    }
}

@Observable
@MainActor
final class MailModel {
    private(set) var screen: AppScreen = .loading
    private(set) var serverAddress: String
    private(set) var serverInfo: ServerInfo?
    private(set) var directory: DirectoryData?
    private(set) var viewData: ViewData?
    private(set) var draftRows: [DraftRow] = []
    private(set) var reader: ReaderWithBodies?
    private(set) var readerKey: MailKey?
    private(set) var readerError = ""
    private(set) var loadingReader = false
    private(set) var compose: ComposeDraft?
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
    private var viewEpoch = 0
    private var revision = 0

    init() {
        serverAddress = ServerEndpoint.defaultOrigin
    }

    var accounts: [AccountEntry] { directory?.accounts ?? [] }
    var canCompose: Bool { accounts.contains(where: \.canDraft) }
    var readerMessages: [ReaderMessage] { reader?.page?.messages ?? [] }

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

    func addAccount(provider: String, address: String, password: String) async throws {
        guard let client else { throw MailClientError.unauthorized }
        do {
            try await client.addAccount(provider: provider, address: address, password: password)
        } catch {
            _ = handleUnauthorized(error)
            throw error
        }
        await refresh()
    }

    func signOut() async {
        guard let client else { return }
        do {
            let revoked = try await client.logout()
            resetSession()
            if !revoked { errorMessage = "Signed out on this device. The server could not confirm sign-out." }
        } catch { errorMessage = error.localizedDescription }
    }

    private func resetSession() {
        viewGeneration += 1
        scope = "@inboxes"
        tab = nil
        revision = 0
        isLoading = false
        loadingReader = false
        readerError = ""
        client = endpoint.map { MailClient(endpoint: $0) }
        serverInfo = nil
        directory = nil
        viewData = nil
        draftRows = []
        reader = nil
        readerKey = nil
        compose = nil
        screen = .signIn
        errorMessage = ""
        statusMessage = ""
    }

    func refresh() async {
        guard screen == .mail, let client, !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            serverInfo = try await client.fetchInfo()
            try await loadSnapshot()
        } catch {
            handle(error)
        }
    }

    func selectScope(_ newScope: String) async {
        guard newScope != scope else { return }
        scope = newScope
        tab = nil
        viewData = nil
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
        guard let cursor = viewData?.next, !isLoading else { return }
        await loadView(after: cursor)
    }

    func openReader(_ key: MailKey) async {
        guard let client else { return }
        readerKey = key
        reader = nil
        readerError = ""
        loadingReader = true
        do {
            let response = try await client.command(
                ["ReaderWithBodies": ["key": ["account": key.account, "id": key.id], "after": NSNull(), "bodies": NSNull()]],
                as: ReaderResponse.self
            )
            guard readerKey == key else { return }
            reader = response.reader
            if let pageRevision = response.reader?.page?.revision { revision = max(revision, pageRevision) }
            loadingReader = false
            if response.reader?.page?.messages?.contains(where: { $0.header?.unread == true }) == true {
                await submitMail(key: key, action: ["Read": true], opened: true, reloadList: true)
            }
        } catch {
            loadingReader = false
            handle(error, reader: true)
        }
    }

    func toggleStar(_ key: MailKey, currentValue: Bool) async {
        await submitMail(key: key, action: ["Star": !currentValue], reloadList: true)
    }

    func startDraft(mode: String = "New", account requestedAccount: String? = nil, parent: String? = nil) async {
        guard let client else { return }
        let account = requestedAccount ?? defaultDraftAccount
        guard let account else {
            errorMessage = "No account can save drafts. Add an account to continue."
            return
        }
        do {
            let response = try await client.command(
                ["BeginDraft": ["from": NSNull(), "account": account, "mode": mode, "parent": parent.map { $0 as Any } ?? NSNull()]],
                as: DraftResponse.self
            )
            guard let draft = response.draft else { throw MailClientError.invalidResponse }
            guard self.client === client else { return }
            compose = ComposeDraft(draft)
            errorMessage = ""
        } catch {
            handle(error)
        }
    }

    func openDraft(_ row: DraftRow) async {
        guard let client else { return }
        do {
            let response = try await client.command(["GetDraft": row.id], as: DraftResponse.self)
            guard let draft = response.draft else { throw MailClientError.invalidResponse }
            guard self.client === client else { return }
            compose = ComposeDraft(draft)
        } catch {
            handle(error)
        }
    }

    func saveCompose() async -> Bool {
        guard let client, let compose, !compose.isSaving else { return false }
        compose.isSaving = true
        compose.error = ""
        defer { compose.isSaving = false }
        do {
            let response = try await client.command(["SaveDraft": savePayload(for: compose)], as: SaveDraftResponse.self)
            guard let draft = response.draft ?? response.savedCopy?.draft else {
                throw MailClientError.invalidResponse
            }
            compose.data = draft
            statusMessage = "Draft saved"
            await loadDraftRows()
            return true
        } catch {
            compose.error = error.localizedDescription
            handleUnauthorized(error)
            return false
        }
    }

    func closeCompose() async {
        guard compose != nil, await saveCompose() else { return }
        compose = nil
    }

    func sendCompose() async {
        guard let client, let compose, !compose.isSending else { return }
        guard accounts.first(where: { $0.info?.id == compose.data.account })?.rights?.canSend == true else {
            compose.error = "Set up sending for this account, then try again."
            return
        }
        guard !RecipientList.parse(compose.to).isEmpty else {
            compose.error = "Add at least one recipient in To."
            return
        }
        compose.isSending = true
        defer { compose.isSending = false }
        guard await saveCompose() else { return }
        do {
            let response = try await client.command(
                ["SendDraft": ["id": compose.data.id, "revision": compose.data.revision]],
                as: SubmissionResponse.self
            )
            guard let submission = response.submission else { throw MailClientError.invalidResponse }
            self.compose = nil
            statusMessage = submission.state == "failed" ? "Could not send this message. Check the outbox." : "Message queued"
            await refresh()
        } catch {
            compose.error = error.localizedDescription
            handleUnauthorized(error)
        }
    }

    func discardCompose() async {
        guard let client, let compose, !compose.isSending else { return }
        do {
            try await client.performCommand(["DiscardDraft": ["id": compose.data.id, "revision": compose.data.revision]])
            self.compose = nil
            statusMessage = "Draft discarded"
            await loadDraftRows()
        } catch {
            compose.error = error.localizedDescription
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
            if let box = directory?.boxes?.first(where: { $0.id == scope }) { return box.title }
            if let box = directory?.unified?.first(where: { $0.id == scope }) { return box.title }
            return viewData?.title ?? "Mail"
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
        guard generation == viewGeneration else { return }
        let viewResponse = try await client.command(viewCommand(after: nil), as: ViewResponse.self)
        let draftsResponse = try await client.command(
            ["DraftRows": ["account": NSNull(), "limit": 200]],
            as: DraftRowsResponse.self
        )
        guard self.client === client, generation == viewGeneration else { return }
        viewData = viewResponse.view
        draftRows = draftsResponse.rows ?? []
        if let directoryRevision = directoryResponse.directory?.revision { revision = max(revision, directoryRevision) }
        if let viewRevision = viewResponse.view?.revision { revision = max(revision, viewRevision) }
        if scope == "@inboxes", tab == nil { tab = viewResponse.view?.activeTab }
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
            if cursor == nil, scope == "@inboxes", tab == nil { tab = incoming.activeTab }
            if cursor != nil, var current = viewData {
                current.rows = (current.rows ?? []) + (incoming.rows ?? [])
                current.next = incoming.next
                viewData = current
            } else {
                viewData = incoming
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
            handleUnauthorized(error)
        }
    }

    private func viewCommand(after cursor: String?) -> [String: Any] {
        let routeScope: Any
        switch scope {
        case "@inboxes": routeScope = "Inboxes"
        case "@starred": routeScope = "Starred"
        default: routeScope = ["Mailbox": scope]
        }
        return [
            "View": [
                "preset": "splits",
                "route": ["scope": routeScope, "stack": NSNull(), "all": false, "tab": scope == "@inboxes" ? (tab as Any? ?? NSNull()) : NSNull(), "more": false, "open": []],
                "epoch": viewEpoch,
                "after": cursor as Any? ?? NSNull(),
                "limit": 40,
                "at_revision": NSNull(),
            ],
        ]
    }

    private func submitMail(key: MailKey, action: [String: Any], opened: Bool = false, reloadList: Bool) async {
        guard let client else { return }
        var payload: [String: Any] = [
            "key": ["account": key.account, "id": key.id],
            "scope": scope,
            "revision": revision,
            "action": action,
        ]
        if opened { payload["opened"] = true }
        do {
            let answer = try await client.command(["SubmitMail": payload], as: MailActionResult.self)
            if answer.changed { revision += 1 }
            if reloadList { await loadView() }
        } catch {
            handle(error)
        }
    }

    private func savePayload(for compose: ComposeDraft) -> [String: Any] {
        var payload: [String: Any] = [
            "from": compose.from.nonEmpty.map { $0 as Any } ?? NSNull(),
            "id": compose.data.id,
            "revision": compose.data.revision,
            "fields": [
                "request_read_receipt": false,
                "to": RecipientList.parse(compose.to),
                "cc": RecipientList.parse(compose.cc),
                "bcc": RecipientList.parse(compose.bcc),
                "subject": compose.subject,
                "body": compose.body,
            ],
        ]
        if directory?.keepDraftCopy == true {
            payload["preserve"] = [
                "account": compose.data.account,
                "from": compose.from.nonEmpty.map { $0 as Any } ?? NSNull(),
                "files": compose.data.attachments?.map(\.id) ?? [],
                "quote": compose.data.quote ?? "",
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
        resetSession()
        errorMessage = "Your session has expired. Sign in again."
        return true
    }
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
