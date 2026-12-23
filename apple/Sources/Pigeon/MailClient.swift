import Foundation

struct ServerEndpoint: Equatable {
    static let defaultOrigin = "https://pigeon.karstenpalmer.com"
    let url: URL
    let origin: String

    init(_ rawValue: String) throws {
        guard rawValue.trimmingCharacters(in: .whitespacesAndNewlines) == Self.defaultOrigin,
              let components = URLComponents(string: Self.defaultOrigin), let host = components.host else {
            throw MailClientError.invalidServer
        }
        guard let url = components.url else { throw MailClientError.invalidServer }
        self.url = url
        self.origin = "https://\(host.lowercased())"
    }

    static let pigeon = try! ServerEndpoint(defaultOrigin)

    #if DEBUG
    /// Only a test copy may open a server on this computer.
    init?(testing rawValue: String) {
        guard let url = URL(string: rawValue), url.host == "127.0.0.1" else { return nil }
        self.url = url
        origin = rawValue
    }
    #endif

    func url(for path: String) -> URL {
        URL(string: path, relativeTo: url)?.absoluteURL ?? url
    }
}

enum MailClientError: LocalizedError {
    case invalidServer
    case unauthorized
    case invalidResponse
    case missingSessionCookie
    case redirectRejected
    case missingVaultPRF
    case httpStatus(Int)
    case serverFault(String)

    var errorDescription: String? {
        switch self {
        case .invalidServer: "Pigeon uses https://pigeon.karstenpalmer.com."
        case .unauthorized: "Your session has expired. Sign in again."
        case .invalidResponse: "The server returned an invalid response."
        case .missingSessionCookie: "The server did not return a session cookie."
        case .redirectRejected: "The server redirected this request. Pigeon stopped it."
        case .missingVaultPRF: "This passkey can’t unlock the mail vault. Use a passkey with PRF support, then try again."
        case .httpStatus(503): "Pigeon’s server didn’t answer. Try again in a moment."
        case let .httpStatus(status): "The server returned HTTP \(status)."
        case let .serverFault(message): message
        }
    }
}

@MainActor
final class MailClient {
    private let endpoint: ServerEndpoint
    private let keychain: SessionKeychain
    private let session: URLSession
    private var cookie: String?
    private var senderIcons: [String: Data] = [:]
    private var senderIconOrder: [String] = []
    private var senderIconRequests: [String: (UUID, Task<Data?, Never>)] = [:]
    private var senderIconGeneration = 0

    init(endpoint: ServerEndpoint, cookie: String? = nil, keychain: SessionKeychain = SessionKeychain()) {
        self.endpoint = endpoint
        self.cookie = cookie
        self.keychain = keychain
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        session = URLSession(configuration: configuration, delegate: RedirectBlocker(), delegateQueue: nil)
    }

    func fetchInfo() async throws -> ServerInfo {
        let data = try await request(path: "/api/info", method: "GET")
        let info = try decode(ServerInfo.self, from: data)
        guard info.protocolVersion == 1 else { throw MailClientError.invalidResponse }
        return info
    }

    @discardableResult
    func exchange(code: String, verifier: String) async throws -> String {
        guard code.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil,
              verifier.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil else {
            throw MailClientError.invalidResponse
        }
        let body = try JSONSerialization.data(withJSONObject: ["code": code, "verifier": verifier])
        let (_, response) = try await send(path: "/auth/exchange", method: "POST", body: body, includeCookie: false)
        guard (200..<300).contains(response.statusCode) else {
            if response.statusCode == 401 || response.statusCode == 403 { throw MailClientError.unauthorized }
            throw response.statusCode >= 300 && response.statusCode < 400
                ? MailClientError.redirectRejected
                : MailClientError.httpStatus(response.statusCode)
        }
        guard let sessionCookie = Self.sessionCookie(from: response, for: endpoint.url) else {
            throw MailClientError.missingSessionCookie
        }
        try keychain.save(sessionCookie, origin: endpoint.origin)
        clearSenderIconCache()
        cookie = sessionCookie
        return sessionCookie
    }

    func authenticationOptions() async throws -> AuthenticationOptions {
        let body = try JSONSerialization.data(withJSONObject: [:])
        let data = try await request(path: "/auth/options", method: "POST", body: body)
        return try decode(AuthenticationOptions.self, from: data)
    }

    func verifyAuthentication(response: [String: Any], vault: String) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["response": response, "vault": vault])
        let (data, result) = try await send(path: "/auth/verify", method: "POST", body: body, includeCookie: false)
        guard result.statusCode == 200 else {
            if result.statusCode == 401 { throw MailClientError.unauthorized }
            if (300..<400).contains(result.statusCode) { throw MailClientError.redirectRejected }
            throw Self.serverError(from: data, status: result.statusCode)
        }
        guard let sessionCookie = Self.sessionCookie(from: result, for: endpoint.url) else {
            throw MailClientError.missingSessionCookie
        }
        try keychain.save(sessionCookie, origin: endpoint.origin)
        clearSenderIconCache()
        cookie = sessionCookie
    }

    /// Returns true if the address was already there and only its app password is new.
    func addAccount(provider: String, address: String, password: String, alias: String? = nil) async throws -> Bool {
        var fields = [
            "provider": provider,
            "address": address,
            "password": password,
        ]
        if provider == "icloud" { fields["alias"] = alias?.nonEmpty }
        let body = try JSONSerialization.data(withJSONObject: fields)
        let (data, response) = try await send(path: "/api/accounts", method: "POST", body: body, includeCookie: true)
        guard response.statusCode == 200 else {
            if response.statusCode == 401 {
                clearSession()
                throw MailClientError.unauthorized
            }
            if (300..<400).contains(response.statusCode) { throw MailClientError.redirectRejected }
            throw Self.serverError(from: data, status: response.statusCode)
        }
        let answer = try decode(OKResponse.self, from: data)
        guard answer.ok else { throw MailClientError.invalidResponse }
        return answer.updated == true
    }

    /// One file of a message, straight onto the disk.
    func download(_ part: String, of key: MailKey, to file: URL, progress: @escaping @Sendable (Int64) -> Void) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["key": ["account": key.account, "id": key.id], "part": part] as [String: Any])
        do { try await FileDownload(to: file, progress: progress).run(call("/api/file", method: "POST", body: body), in: session) } catch {
            if case MailClientError.unauthorized = error { clearSession() }
            throw error
        }
    }

    nonisolated static func refusal(status: Int, body: Data) -> MailClientError {
        if status == 401 { return .unauthorized }
        if (300..<400).contains(status) { return .redirectRejected }
        let answer = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
        return answer?["fault"].map { .serverFault(describe($0)) } ?? serverError(from: body, status: status)
    }

    func trackedMail() async throws -> [TrackedMessage] {
        let data = try await request(path: "/api/tracking", method: "GET")
        return try decode(TrackingResponse.self, from: data).items
    }

    func stopTracking(id: String) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["id": id])
        let data = try await request(path: "/api/tracking", method: "POST", body: body)
        guard try decode(OKResponse.self, from: data).ok else { throw MailClientError.invalidResponse }
    }

    func categoryHistory(action: String, since: String? = nil, id: String? = nil) async throws -> CategoryHistoryStatus {
        var fields: [String: String] = ["action": action]
        if let since { fields["since"] = since }
        if let id { fields["id"] = id }
        let body = try JSONSerialization.data(withJSONObject: fields)
        let data = try await request(path: "/api/category-history", method: "POST", body: body)
        return try decode(CategoryHistoryStatus.self, from: data)
    }

    func logout() async throws -> Bool {
        let result = try? await send(path: "/auth/logout", method: "POST", body: nil, includeCookie: true)
        try keychain.clear()
        cookie = nil
        clearSenderIconCache()
        return result?.1.statusCode == 204
    }

    func clearSession() {
        cookie = nil
        try? keychain.clear()
        clearSenderIconCache()
    }

    func senderIconData(path: String) async -> Data? {
        guard Self.isValidSenderIconPath(path), cookie != nil else { return nil }
        if let data = senderIcons[path] { return data }
        if let request = senderIconRequests[path] { return await request.1.value }
        let generation = senderIconGeneration
        let requestID = UUID()
        let request = Task { [weak self] () -> Data? in
            guard let self,
                  let (data, response) = try? await self.send(path: path, method: "GET", body: nil,
                                                              includeCookie: true, accept: "image/png, image/jpeg"),
                  (200..<300).contains(response.statusCode), data.count <= 2_000_000,
                  data.starts(with: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) ||
                    data.starts(with: [0xff, 0xd8, 0xff]) else { return nil }
            guard self.senderIconGeneration == generation else { return nil }
            self.senderIcons[path] = data
            self.senderIconOrder.append(path)
            if self.senderIconOrder.count > 128 {
                self.senderIcons.removeValue(forKey: self.senderIconOrder.removeFirst())
            }
            return data
        }
        senderIconRequests[path] = (requestID, request)
        let data = await request.value
        if senderIconRequests[path]?.0 == requestID { senderIconRequests.removeValue(forKey: path) }
        return data
    }

    nonisolated static func isValidSenderIconPath(_ path: String) -> Bool {
        let prefix = "/sender-icons/"
        if path.hasPrefix(prefix), path.hasSuffix(".png") {
            let slug = path.dropFirst(prefix.count).dropLast(4)
            return !slug.isEmpty && slug.utf8.count <= 64 &&
                slug.utf8.allSatisfy { (48...57).contains($0) || (97...122).contains($0) || $0 == 45 }
        }
        let uuid = path.dropFirst("/api/sender-icon/".count)
        return path.hasPrefix("/api/sender-icon/") && uuid.range(
            of: #"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"#,
            options: .regularExpression
        ) != nil
    }

    private func clearSenderIconCache() {
        senderIconGeneration += 1
        senderIcons.removeAll()
        senderIconOrder.removeAll()
        senderIconRequests.values.forEach { $0.1.cancel() }
        senderIconRequests.removeAll()
    }

    func command<T: Decodable>(_ value: Any, as type: T.Type) async throws -> T {
        let body = try JSONSerialization.data(withJSONObject: ["command": value])
        let data = try await request(path: "/api/command", method: "POST", body: body)
        let object = try JSONSerialization.jsonObject(with: data)
        guard let envelope = object as? [String: Any] else { throw MailClientError.invalidResponse }
        if let fault = envelope["fault"] {
            throw MailClientError.serverFault(Self.describe(fault))
        }
        guard let answer = envelope["answer"] else { throw MailClientError.invalidResponse }
        let answerData = try JSONSerialization.data(withJSONObject: answer, options: [.fragmentsAllowed])
        return try decode(type, from: answerData)
    }

    /// Tells this device when to look again. Mail itself only travels in HTTPS responses.
    func openUpdates() -> URLSessionWebSocketTask? {
        guard let cookie, var parts = URLComponents(url: endpoint.url(for: "/api/connect"), resolvingAgainstBaseURL: true) else { return nil }
        parts.scheme = "wss"
        guard let url = parts.url else { return nil }
        var request = URLRequest(url: url)
        request.setValue(endpoint.origin, forHTTPHeaderField: "Origin")
        request.setValue(cookie, forHTTPHeaderField: "Cookie")
        let socket = session.webSocketTask(with: request)
        socket.resume()
        return socket
    }

    func performCommand(_ value: Any) async throws {
        let _: JSONValue = try await command(value, as: JSONValue.self)
    }

    private func request(path: String, method: String, body: Data? = nil) async throws -> Data {
        let (data, response) = try await send(path: path, method: method, body: body, includeCookie: true)
        guard (200..<300).contains(response.statusCode) else {
            if response.statusCode == 401 {
                clearSession()
                throw MailClientError.unauthorized
            }
            if response.statusCode >= 300 && response.statusCode < 400 {
                throw MailClientError.redirectRejected
            }
            throw MailClientError.httpStatus(response.statusCode)
        }
        return data
    }

    private func send(path: String, method: String, body: Data?, includeCookie: Bool,
                      accept: String = "application/json") async throws -> (Data, HTTPURLResponse) {
        let request = call(path, method: method, body: body, includeCookie: includeCookie, accept: accept)
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw MailClientError.invalidResponse }
        return (data, response)
    }

    private func call(_ path: String, method: String, body: Data?, includeCookie: Bool = true, accept: String = "application/json") -> URLRequest {
        var request = URLRequest(url: endpoint.url(for: path))
        request.httpMethod = method
        request.setValue(endpoint.origin, forHTTPHeaderField: "Origin")
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if includeCookie, let cookie {
            request.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        return request
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw MailClientError.invalidResponse
        }
    }

    static func sessionCookie(from response: HTTPURLResponse, for url: URL) -> String? {
        var headers: [String: String] = [:]
        for (key, value) in response.allHeaderFields {
            if let key = key as? String, let value = value as? String { headers[key] = value }
        }
        return HTTPCookie.cookies(withResponseHeaderFields: headers, for: url)
            .first(where: { $0.name == "crypt_session" && $0.isSecure && !$0.value.isEmpty })
            .map { "\($0.name)=\($0.value)" }
    }

    nonisolated private static func serverError(from data: Data, status: Int) -> MailClientError {
        if let payload = try? JSONDecoder().decode(ServerErrorResponse.self, from: data),
           let message = payload.error?.nonEmpty {
            return .serverFault(message)
        }
        return .httpStatus(status)
    }

    nonisolated private static func describe(_ fault: Any) -> String {
        if let message = fault as? String {
            switch message {
            case "Stale": return "Mail changed. Refresh and try again."
            case "Unauthorized": return "Your session has expired. Sign in again."
            case "ReadOnly": return "This mailbox is read only."
            default: return message
            }
        }
        if let dictionary = fault as? [String: Any] {
            if let reason = dictionary["reason"] as? String { return reason }
            if let message = dictionary["message"] as? String { return message }
        }
        return "The server could not complete that request."
    }
}

struct AuthenticationOptions: Decodable {
    let challenge: String
}

struct TrackedMessage: Decodable, Identifiable {
    let id: String
    let account: String
    let subject: String
    let sent: Double
    let opened: Double?
}

private struct TrackingResponse: Decodable {
    let items: [TrackedMessage]
}

private struct OKResponse: Decodable {
    let ok: Bool
    let updated: Bool?
}

nonisolated private struct ServerErrorResponse: Decodable {
    let error: String?
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    init?(base64URL value: String) {
        let base64 = value.replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let padded = base64 + String(repeating: "=", count: (4 - base64.count % 4) % 4)
        self.init(base64Encoded: padded)
    }
}

private final class RedirectBlocker: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    nonisolated func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

private enum JSONValue: Decodable {
    case object
    case array
    case string(String)
    case number(Double)
    case bool(Bool)
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null }
        else if let value = try? container.decode(Bool.self) { self = .bool(value) }
        else if let value = try? container.decode(Double.self) { self = .number(value) }
        else if let value = try? container.decode(String.self) { self = .string(value) }
        else if (try? decoder.container(keyedBy: EmptyCodingKey.self)) != nil { self = .object }
        else { self = .array }
    }
}

private struct EmptyCodingKey: CodingKey {
    let stringValue: String
    let intValue: Int? = nil
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}
