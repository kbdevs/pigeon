import SwiftUI

/// Grayscale by design. Sender logos and the mail itself bring the only color.
extension ShapeStyle where Self == Color {
    static var page: Color { Color(white: 0.04) }
    static var raised: Color { Color(white: 0.1) }
    static var control: Color { Color(white: 0.16) }
    static var line: Color { Color.white.opacity(0.1) }
    static var ink: Color { Color(white: 0.96) }
    static var ink2: Color { Color(white: 0.68) }
    static var ink3: Color { Color(white: 0.54) }
}

extension EnvironmentValues {
    /// The side where an iPhone Duo keeps its buttons, so that a short screen has more room for mail.
    /// Nil wherever bars run along the top and the bottom, as on every other iPhone.
    var buttonSide: HorizontalEdge? { if #available(iOS 27.1, *) { toolbarVerticalEdge } else { nil } }
}

extension View {
    /// Text selected inside this scroll view’s content is the system blue. The app’s near-white vanishes on a white email.
    func blueSelection() -> some View { background { SelectionTint().accessibilityHidden(true) } }
}

/// Text that is only read ignores `tint` and takes the color of the UIKit view around it. A text field follows `tint`.
private struct SelectionTint: UIViewRepresentable {
    final class Finder: UIView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            // The view that holds the content, so the refresh spinner beside it stays gray.
            sequence(first: self as UIView, next: \.superview).first { $0.superview is UIScrollView }?.tintColor = .systemBlue
        }
    }

    func makeUIView(context: Context) -> Finder {
        let view = Finder()
        view.isUserInteractionEnabled = false
        return view
    }
    func updateUIView(_ view: Finder, context: Context) {}
}

/// The one thing to do on a screen.
struct SolidButtonStyle: ButtonStyle {
    var wide = false
    /// Black on a light email, where white would disappear.
    var inverted = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.pigeon(.body, weight: .semibold))
            .foregroundStyle(inverted ? Color.white : .black)
            .padding(.horizontal, 22)
            .frame(maxWidth: wide ? .infinity : nil, minHeight: 50)
            .background(inverted ? Color(white: 0.08) : .ink, in: Capsule())
            .opacity(isEnabled ? 1 : 0.35)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.snappy(duration: 0.15), value: configuration.isPressed)
    }
}

/// Everything else that needs a shape.
struct QuietButtonStyle: ButtonStyle {
    var on = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.pigeon(.footnote, weight: .medium))
            .foregroundStyle(on ? Color.black : .ink)
            .padding(.horizontal, 13)
            .frame(minHeight: 34)
            .background(on ? Color.ink : .control, in: Capsule())
            .opacity(isEnabled ? (configuration.isPressed ? 0.7 : 1) : 0.4)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .animation(.snappy(duration: 0.15), value: on)
    }
}

/// A full-width row that answers a touch before anything loads.
struct RowButtonStyle: ButtonStyle {
    var selected = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .background(selected || configuration.isPressed ? Color.control : .clear,
                        in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

/// White means on, in a palette without an accent color.
struct PigeonToggleStyle: ToggleStyle {
    /// Only the switch, for a row that already names it.
    var bare = false

    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            HStack(spacing: 16) {
                if !bare { configuration.label.frame(maxWidth: .infinity, alignment: .leading) }
                Capsule().fill(configuration.isOn ? Color.ink : .control)
                    .frame(width: 50, height: 30)
                    .overlay(alignment: configuration.isOn ? .trailing : .leading) {
                        Circle().fill(configuration.isOn ? Color.black : .ink2).padding(4)
                    }
                    .animation(.snappy(duration: 0.18), value: configuration.isOn)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .sensoryFeedback(.selection, trigger: configuration.isOn)
        .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
    }
}

/// The bird keeps an empty screen from looking broken.
struct EmptyNest<Actions: View>: View {
    let title: String
    var detail: String?
    @ViewBuilder var actions: Actions

    var body: some View {
        VStack(spacing: 0) {
            Image("PigeonCutout").resizable().scaledToFit().frame(width: 132)
                .mask(LinearGradient(colors: [.black, .black, .clear], startPoint: .top, endPoint: .bottom))
                .accessibilityHidden(true)
            Text(title).font(.pigeon(.title3, weight: .semibold)).foregroundStyle(.ink)
                .padding(.top, 10)
            if let detail {
                Text(detail).font(.pigeon(.subheadline)).foregroundStyle(.ink2).lineSpacing(3)
                    .padding(.top, 6)
            }
            actions.padding(.top, 18)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: 300)
        .padding(24)
        .accessibilityElement(children: .contain)
    }
}

extension EmptyNest where Actions == EmptyView {
    init(title: String, detail: String? = nil) {
        self.init(title: title, detail: detail) { EmptyView() }
    }
}

/// Small group titles. They are the only labels allowed above a list.
struct GroupTitle: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).font(.pigeon(.footnote, weight: .medium)).foregroundStyle(.ink3)
            .accessibilityAddTraits(.isHeader)
    }
}
