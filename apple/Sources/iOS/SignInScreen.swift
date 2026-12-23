import SwiftUI

struct SignInScreen: View {
    let model: MailModel
    @State private var fold: CGFloat = 0

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 24)
            Image("PigeonCutout").resizable().scaledToFit()
                .frame(maxWidth: 400)
                .mask(LinearGradient(stops: [.init(color: .black, location: 0.62), .init(color: .clear, location: 0.98)],
                                     startPoint: .top, endPoint: .bottom))
                .accessibilityHidden(true)
            Text("Pigeon").font(.pigeon(.largeTitle, weight: .bold)).tracking(-1).foregroundStyle(.ink)
                .padding(.top, 4)
            Spacer(minLength: 24)
            VStack(spacing: 12) {
                if let error = model.errorMessage.nonEmpty {
                    Text(error).font(.pigeon(.subheadline)).foregroundStyle(.ink2).lineSpacing(3)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityLabel("Sign-in problem: \(error)")
                }
                Button { Task { await model.signInWithNativePasskey() } } label: {
                    HStack(spacing: 10) {
                        if model.isLoading { ProgressView().tint(.black) }
                        else { Image(systemName: "person.badge.key.fill").font(.system(size: 16, weight: .semibold)) }
                        Text("Sign in with passkey")
                    }
                }
                .buttonStyle(SolidButtonStyle(wide: true))
                if model.errorMessage.nonEmpty != nil {
                    Button("Use the browser instead") { Task { await model.signInWithPasskey() } }
                        .buttonStyle(.plain)
                        .font(.pigeon(.subheadline, weight: .medium)).foregroundStyle(.ink)
                        .frame(minHeight: 44)
                }
            }
            .disabled(model.isLoading)
            .frame(maxWidth: 380)
            .padding(.horizontal, 24)
            .padding(.bottom, 20)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // While an iPhone Duo is half open, everything sits on one side of the fold.
        .padding(.leading, fold)
        .background(.page)
        .onGeometryChange(for: CGFloat.self) { space in
            guard #available(iOS 27.1, *), let fold = space.reservedRegions(kind: .division).first?.frame, fold.height > fold.width else { return 0 }
            return fold.maxX
        } action: { fold = $0 }
    }
}
