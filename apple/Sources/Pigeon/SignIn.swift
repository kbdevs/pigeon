import AuthenticationServices
import CryptoKit
import SwiftUI

#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

@MainActor
final class PasskeyAuthenticator: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private let anchor: ASPresentationAnchor

    init(window: ASPresentationAnchor) {
        anchor = window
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
        let url = URL(string: "https://pigeon.karstenpalmer.com/#native=\(challenge)")!

        return try await withCheckedThrowingContinuation { continuation in
            let authentication = ASWebAuthenticationSession(url: url, callbackURLScheme: "pigeon-mail") { callback, error in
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

private struct WebPasskeyButton: View {
    @Bindable var model: MailModel

    var body: some View {
        PasskeyButton(isLoading: model.isLoading) {
            await model.signInWithPasskey()
        }
    }
}

private struct PasskeyButton: View {
    let isLoading: Bool
    let action: () async -> Void

    var body: some View {
        Button {
            Task { await action() }
        } label: {
            HStack(spacing: 10) {
                if isLoading {
                    ProgressView().controlSize(.small).tint(.black).accessibilityHidden(true)
                }
                Text("Sign in with passkey")
                    .fontWeight(.semibold)
            }
            .frame(maxWidth: .infinity, minHeight: 52)
            .foregroundStyle(.black)
            .background(.white, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(isLoading)
        .accessibilityLabel(isLoading ? "Signing in with passkey" : "Sign in with passkey")
    }
}

struct SignInView: View {
    @Bindable var model: MailModel

    @ViewBuilder
    private var signInAction: some View {
        #if os(iOS)
        if #available(iOS 18.0, *) {
            PasskeyButton(isLoading: model.isLoading) { await model.signInWithNativePasskey() }
        } else {
            WebPasskeyButton(model: model)
        }
        #else
        WebPasskeyButton(model: model)
        #endif
    }

    var body: some View {
        GeometryReader { bounds in
            VStack(spacing: 26) {
                Image("PigeonMark")
                    .resizable()
                    .frame(width: 82, height: 82)
                    .clipShape(RoundedRectangle(cornerRadius: 19, style: .continuous))
                    .accessibilityHidden(true)

                VStack(spacing: 6) {
                    Text("Pigeon")
                        .font(.pigeon(.largeTitle, weight: .bold))
                    Text(model.serverAddress.replacingOccurrences(of: "https://", with: ""))
                        .font(.pigeon(.subheadline))
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }

                VStack(spacing: 14) {
                    signInAction
                    if let error = model.errorMessage.nonEmpty {
                        Text(error)
                            .font(.pigeon(.callout))
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityLabel("Sign-in error: \(error)")
                        #if os(iOS)
                        if #available(iOS 18.0, *) {
                            Button("Use your passkey in the browser") {
                                Task { await model.signInWithPasskey() }
                            }
                            .foregroundStyle(.primary)
                            .font(.pigeon(.callout, weight: .medium))
                            .frame(minHeight: 44)
                            .disabled(model.isLoading)
                        }
                        #endif
                    }
                }
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: 340)
            .padding(26)
            .frame(maxWidth: .infinity, minHeight: bounds.size.height)
        }
    }
}
