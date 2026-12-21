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
        try clear()
        var query = baseQuery(origin: origin)
        query[kSecValueData as String] = Data(cookie.utf8)
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError.write(status) }
    }

    func clear() throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainError.delete(status)
        }
    }

    private func baseQuery(origin: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: origin,
        ]
    }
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
