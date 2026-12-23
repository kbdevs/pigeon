import Foundation
import Security

struct SessionKeychain {
    private let service = "com.sonjawohlgemuth.pigeon.session"

    func load(origin: String) throws -> String? {
        var query = baseQuery(origin: origin)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data,
              let cookie = String(data: data, encoding: .utf8) else {
            throw KeychainError.read(status)
        }
        return cookie
    }

    func save(_ cookie: String, origin: String) throws {
        try clear(origin: origin)
        var query = baseQuery(origin: origin)
        query[kSecValueData as String] = Data(cookie.utf8)
        query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError.write(status) }
    }

    func clear(origin: String = ServerEndpoint.defaultOrigin) throws {
        #if os(macOS)
        let query = baseQuery(origin: origin)
        #else
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
        ]
        #endif
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainError.delete(status)
        }
    }

    private func baseQuery(origin: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: origin + build,
        ]
    }

    #if os(macOS)
    /// Without a developer certificate, macOS takes every update for a stranger. It asks for the login password before that app may read, replace or delete the old item.
    /// So each build keeps a session of its own, and an update asks for the passkey once.
    private let build: String = {
        var code: SecCode?, file: SecStaticCode?, details: CFDictionary?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code, SecCodeCopyStaticCode(code, [], &file) == errSecSuccess, let file,
              SecCodeCopySigningInformation(file, SecCSFlags(rawValue: kSecCSSigningInformation), &details) == errSecSuccess, let details = details as? [String: Any],
              details[kSecCodeInfoTeamIdentifier as String] == nil, let hash = details[kSecCodeInfoUnique as String] as? Data else { return "" }
        return "#" + hash.prefix(8).map { String(format: "%02x", $0) }.joined()
    }()
    #else
    private let build = ""
    #endif
}

private enum KeychainError: LocalizedError {
    case read(OSStatus)
    case write(OSStatus)
    case delete(OSStatus)

    var errorDescription: String? {
        switch self {
        case let .read(status): "Could not read the saved session (\(status))."
        case let .write(status): "Could not save the session securely (\(status))."
        case let .delete(status): "Could not clear the saved session (\(status))."
        }
    }
}
