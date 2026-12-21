import AuthenticationServices
import CryptoKit
import SwiftUI

#if os(macOS)
import AppKit

enum PigeonHost {
    private static var root: URL {
        URL.applicationSupportDirectory.appending(path: "Pigeon", directoryHint: .isDirectory)
    }

    static var hasAccountsCommand: Bool {
        FileManager.default.fileExists(atPath: root.appending(path: "Pigeon Accounts.command").path)
    }

    static var hasPasskeyCommand: Bool {
        FileManager.default.fileExists(atPath: root.appending(path: "Pigeon Passkey.command").path)
    }

    static func openAccounts() {
        NSWorkspace.shared.open(root.appending(path: "Pigeon Accounts.command"))
    }

    static func createPasskey() {
        NSWorkspace.shared.open(root.appending(path: "Pigeon Passkey.command"))
    }
}
#endif

@MainActor
final class PasskeyAuthenticator: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?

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
        #if os(macOS)
        NSApp.keyWindow ?? NSWindow()
        #else
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow) ?? UIWindow()
        #endif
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

private extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

struct SignInView: View {
    @Bindable var model: MailModel

    var body: some View {
        GeometryReader { bounds in
            VStack(spacing: 24) {
                Image("PigeonMark")
                    .resizable()
                    .frame(width: 82, height: 82)
                    .clipShape(RoundedRectangle(cornerRadius: 19, style: .continuous))
                    .accessibilityHidden(true)
                VStack(spacing: 6) {
                    Text("Pigeon").font(.largeTitle.bold())
                    Text(model.serverAddress.replacingOccurrences(of: "https://", with: ""))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
                VStack(spacing: 14) {
                    Button(action: { Task { await model.signInWithPasskey() } }) {
                        HStack {
                            if model.isLoading { ProgressView().tint(.black).controlSize(.small) }
                            Text("Sign in with passkey").fontWeight(.semibold)
                        }
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .foregroundStyle(.black)
                        .background(.white, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .controlSize(.large)
                    .disabled(model.isLoading)

                    #if os(macOS)
                    if PigeonHost.hasPasskeyCommand {
                        Button("Create first passkey", action: PigeonHost.createPasskey)
                            .buttonStyle(.borderless)
                    }
                    if PigeonHost.hasAccountsCommand {
                        Button("Add Account…", action: PigeonHost.openAccounts)
                            .buttonStyle(.borderless)
                    }
                    #endif

                    if let error = model.errorMessage.nonEmpty {
                        Text(error).font(.callout).foregroundStyle(.secondary)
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
