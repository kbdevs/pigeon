import AuthenticationServices
import CryptoKit
import Foundation

#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

@MainActor
final class PasskeyAuthenticator: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private let anchor: ASPresentationAnchor
    private let endpoint: ServerEndpoint

    init(window: ASPresentationAnchor, endpoint: ServerEndpoint = .pigeon) {
        anchor = window
        self.endpoint = endpoint
    }

    static func activeWindow() throws -> ASPresentationAnchor {
        #if os(macOS)
        guard let window = NSApp.keyWindow ?? NSApp.mainWindow else { throw MailClientError.invalidResponse }
        #else
        guard let window = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive && $0.keyWindow != nil })?.keyWindow
        else { throw MailClientError.invalidResponse }
        #endif
        return window
    }

    func authenticate() async throws -> (code: String, verifier: String) {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw MailClientError.invalidResponse
        }
        let verifier = Data(bytes).base64URL
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URL
        let url = URL(string: endpoint.origin + "/#native=\(challenge)")!

        return try await withCheckedThrowingContinuation { continuation in
            let authentication = ASWebAuthenticationSession(url: url, callbackURLScheme: "pigeon-mail") { @Sendable callback, error in
                // The answer can arrive on any thread.
                Task { @MainActor in
                    guard self.session != nil else { return }
                    self.session = nil
                    if let error {
                        continuation.resume(throwing: error)
                    } else if let callback, let code = Self.code(from: callback) {
                        continuation.resume(returning: (code, verifier))
                    } else {
                        continuation.resume(throwing: MailClientError.invalidResponse)
                    }
                }
            }
            authentication.presentationContextProvider = self
            authentication.prefersEphemeralWebBrowserSession = false
            session = authentication
            guard authentication.start() else {
                session = nil
                continuation.resume(throwing: MailClientError.invalidResponse)
                return
            }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        anchor
    }

    static func code(from url: URL) -> String? {
        guard url.scheme == "pigeon-mail", url.host == "auth", url.path.isEmpty,
              url.user == nil, url.password == nil, url.port == nil, url.fragment == nil,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.queryItems?.count == 1,
              components.queryItems?.first?.name == "code",
              let code = components.queryItems?.first?.value,
              code.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil,
              components.percentEncodedQuery == "code=\(code)" else { return nil }
        return code
    }
}

#if os(iOS)
@MainActor
final class PlatformPasskey: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private let window: UIWindow
    private var continuation: CheckedContinuation<ASAuthorization, Error>?
    private var controller: ASAuthorizationController?

    init(window: UIWindow) {
        self.window = window
    }

    func perform(_ request: ASAuthorizationRequest) async throws -> ASAuthorization {
        let controller = ASAuthorizationController(authorizationRequests: [request])
        self.controller = controller
        controller.delegate = self
        controller.presentationContextProvider = self
        defer { self.controller = nil }
        return try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            controller.performRequests()
        }
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor { window }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        let pending = continuation
        continuation = nil
        pending?.resume(returning: authorization)
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        let pending = continuation
        continuation = nil
        pending?.resume(throwing: error)
    }
}
#endif
