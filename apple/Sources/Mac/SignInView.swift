import SwiftUI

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
        WebPasskeyButton(model: model)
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
