import SwiftUI

/// What just happened, and the one thing to do about it.
struct NoticeBar: View {
    let model: MailModel

    var body: some View {
        ZStack {
            if let notice = model.notice {
                strip(notice.text, button: notice.button) { notice.run?() } dismiss: { model.dismissNotice() }
                    .id(notice.id)
            } else if let error = model.errorMessage.nonEmpty, model.screen == .mail, model.viewData?.rows != nil {
                strip(error, button: "Try again") { Task { await model.refresh(force: true) } } dismiss: { model.dismissError() }
                    .id(error)
            }
        }
        .animation(.snappy(duration: 0.25), value: model.notice?.id)
        .animation(.snappy(duration: 0.25), value: model.errorMessage)
        .sensoryFeedback(.impact(weight: .light), trigger: model.notice?.id) { _, new in new != nil }
    }

    private func strip(_ text: String, button: String?, run: @escaping () -> Void, dismiss: @escaping () -> Void) -> some View {
        HStack(spacing: 14) {
            Text(text).font(.pigeon(.subheadline)).foregroundStyle(.ink)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
            if let button {
                Spacer(minLength: 0)
                Button(button, action: run).buttonStyle(.plain)
                    .font(.pigeon(.subheadline, weight: .semibold)).foregroundStyle(.ink)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle().inset(by: -8))
            }
        }
        .padding(.horizontal, 18)
        .frame(minHeight: 48)
        .frame(maxWidth: button == nil ? nil : 420)
        .background(Color(white: 0.19), in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(.line) }
        .shadow(color: .black.opacity(0.4), radius: 16, y: 6)
        .padding(.horizontal, 16)
        .gesture(DragGesture(minimumDistance: 12).onEnded { if $0.translation.height > 8 { dismiss() } })
        .transition(.move(edge: .bottom).combined(with: .opacity))
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.updatesFrequently)
        .onAppear { AccessibilityNotification.Announcement(text).post() }
    }
}
