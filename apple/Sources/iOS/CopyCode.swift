import SwiftUI

/// One tap puts a sign-in code on the clipboard, and the button itself says so.
struct CopyCodeButton<Label: View>: View {
    let code: String
    var onCopy: () -> Void = {}
    @ViewBuilder let label: (_ copied: Bool) -> Label
    @State private var taps = 0
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = code
            withAnimation(.snappy(duration: 0.2)) { copied = true }
            taps += 1
            onCopy()
        } label: { label(copied) }
        .buttonStyle(.plain)
        .sensoryFeedback(.success, trigger: taps)
        .task(id: taps) {
            guard taps > 0 else { return }
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            withAnimation(.snappy(duration: 0.2)) { copied = false }
        }
        .accessibilityLabel(copied ? "Code copied" : "Copy code \(code.map(String.init).joined(separator: " "))")
    }
}

/// Beside a message in the list.
struct CodePill: View {
    let code: String
    let onCopy: () -> Void

    var body: some View {
        CopyCodeButton(code: code, onCopy: onCopy) { copied in
            HStack(spacing: 6) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.system(size: 12, weight: .semibold))
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 15)
                // The code holds the width, so the row does not move when the word changes.
                Text(MailText.spaced(code: code)).monospacedDigit().opacity(copied ? 0 : 1)
                    .overlay(alignment: .leading) { if copied { Text("Copied").fixedSize() } }
            }
            .font(.pigeon(.footnote, weight: .medium)).foregroundStyle(.ink)
            .padding(.horizontal, 12)
            .frame(minHeight: 32)
            .background(.control, in: Capsule())
            .fixedSize()
            .contentShape(Rectangle().inset(by: -7))
        }
    }
}

/// Above an open message, where the eye looks for the code.
struct CodeStrip: View {
    let code: String

    var body: some View {
        CopyCodeButton(code: code) { copied in
            HStack(spacing: 12) {
                Text(MailText.spaced(code: code))
                    .font(.pigeon(.title2, weight: .semibold)).monospacedDigit().tracking(1)
                    .foregroundStyle(.ink)
                    .lineLimit(1).minimumScaleFactor(0.6)
                Spacer(minLength: 0)
                HStack(spacing: 6) {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.system(size: 12, weight: .semibold))
                        .contentTransition(.symbolEffect(.replace))
                        .frame(width: 15)
                    Text("Copy code").opacity(copied ? 0 : 1)
                        .overlay(alignment: .leading) { if copied { Text("Copied").fixedSize() } }
                }
                .font(.pigeon(.footnote, weight: .semibold)).foregroundStyle(.black)
                .padding(.horizontal, 14)
                .frame(minHeight: 36)
                .background(.ink, in: Capsule())
                .fixedSize()
            }
            .padding(.leading, 16).padding(.trailing, 10)
            .frame(minHeight: 56)
            .background(.raised, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .contentShape(Rectangle())
        }
        .padding(.horizontal, 20)
    }
}
