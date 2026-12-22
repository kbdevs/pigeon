import SwiftUI
import UIKit

/// Where a few words become an email. It takes the place of the line the person swiped away.
struct WishBar: View {
    @Bindable var writer: DraftWriter
    /// The message has text already, so the words describe a change.
    let changes: Bool
    var focus: FocusState<ComposeField?>.Binding
    let write: () -> Void
    @ScaledMetric(relativeTo: .callout) private var line = 24

    private var writing: Bool { writer.phase == .writing }
    private var empty: Bool { writer.wish.nonEmpty == nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "sparkles").font(.system(size: 16, weight: .medium)).foregroundStyle(.ink)
                    .symbolEffect(.variableColor.iterative.dimInactiveLayers, isActive: writing)
                    .frame(width: 26, height: line + 24)
                    .accessibilityHidden(true)
                TextField("What the email should say", text: words, prompt: Text(changes ? "What should change?" : "What should it say?")
                    .foregroundStyle(.ink3), axis: .vertical)
                    .lineLimit(1...5)
                    .font(.pigeon(.callout)).foregroundStyle(writing ? Color.ink2 : .ink)
                    .focused(focus, equals: .wish)
                    .submitLabel(.send)
                    .onSubmit(write)
                    .disabled(writing)
                    .frame(minHeight: line)
                    .padding(.vertical, 12)
                button.frame(maxHeight: .infinity, alignment: .bottom)
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(.leading, 12).padding(.trailing, 7)
            .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 24))
            .overlay { Comet(running: writing).animation(.easeOut(duration: 0.3)) { $0.opacity(writing ? 1 : 0) } }
            if let problem = writer.problem.nonEmpty {
                Text(problem).font(.pigeon(.footnote)).foregroundStyle(.ink2).padding(.horizontal, 14)
                    .fixedSize(horizontal: false, vertical: true)
                    .transition(.opacity)
            }
        }
        .onAppear { focus.wrappedValue = .wish }
        .onChange(of: writer.phase) { old, new in
            // After a failure or Stop, the words are ready to change.
            if old == .writing, new == .asking { focus.wrappedValue = .wish }
        }
    }

    // Return sends. A line break in pasted text is only a space.
    private var words: Binding<String> {
        Binding { writer.wish } set: { value in
            let pressed = value.contains("\n") && value.count == writer.wish.count + 1
            writer.wish = value.replacingOccurrences(of: "\n", with: pressed ? "" : " ")
            if pressed { write() }
        }
    }

    private var button: some View {
        let symbol = writing ? "stop.fill" : empty ? "xmark" : "arrow.up"
        return Button {
            if writing { writer.stop() } else if empty {
                writer.close()
                focus.wrappedValue = .body
            } else { write() }
        } label: {
            Image(systemName: symbol).font(.system(size: writing ? 12 : 15, weight: .bold))
                .contentTransition(.symbolEffect(.replace))
                .foregroundStyle(empty ? Color.ink2 : .black)
                .frame(width: 34, height: 34)
                .background(empty ? Color.clear : .ink, in: Circle())
                .frame(height: line + 24)
                .contentShape(Rectangle().inset(by: -6))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(writing ? "Stop" : empty ? "Close" : "Write draft")
    }
}

/// A light that runs around the bar while the model writes.
private struct Comet: View {
    let running: Bool
    @Environment(\.accessibilityReduceMotion) private var still
    private static let lap = 1.7, tail = 40, piece = 0.008

    var body: some View {
        TimelineView(.animation(paused: still || !running)) { time in
            Canvas { context, size in
                let shape = RoundedRectangle(cornerRadius: 24, style: .continuous).path(in: CGRect(origin: .zero, size: size).insetBy(dx: 0.75, dy: 0.75))
                if still { return context.stroke(shape, with: .color(.white.opacity(0.5)), lineWidth: 1.5) }
                let head = time.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: Self.lap) / Self.lap
                for step in 0..<Self.tail {
                    let end = (head - Double(step) * Self.piece + 1).truncatingRemainder(dividingBy: 1)
                    context.stroke(shape.trimmedPath(from: max(0, end - Self.piece), to: end),
                                   with: .color(.white.opacity(pow(1 - Double(step) / Double(Self.tail), 1.6))), lineWidth: 1.5)
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// The finished text settles onto the page in the order it is read. Then the real text field takes over in the same place.
struct ArrivingText: View {
    let text: String
    let done: () -> Void
    @Environment(\.accessibilityReduceMotion) private var still
    @State private var written = 0.0

    var body: some View {
        let end = Double(text.count) + Ink.wave
        Text(text)
            .textRenderer(Ink(written: still ? end : written))
            .opacity(still ? min(written / end, 1) : 1)
            .task {
                // Quick enough to keep up with, however long the text is.
                withAnimation(still ? .easeOut(duration: 0.3) : .linear(duration: min(0.5 + Double(text.count) / 330, 2.6))) { written = end } completion: { done() }
            }
            .accessibilityHidden(true)
    }

    private struct Ink: TextRenderer {
        /// How many letters are on their way at once
        static let wave = 34.0
        var written: Double
        var animatableData: Double {
            get { written }
            set { written = newValue }
        }

        func draw(layout: Text.Layout, in context: inout GraphicsContext) {
            var index = 0.0
            for line in layout {
                for run in line {
                    if written - index - Double(run.count) >= Self.wave {
                        context.draw(run)
                        index += Double(run.count)
                        continue
                    }
                    for letter in run {
                        let progress = (written - index) / Self.wave
                        index += 1
                        if progress <= 0 { return }
                        guard progress < 1 else { context.draw(letter); continue }
                        let settled = 1 - pow(1 - progress, 3)
                        var ink = context
                        ink.opacity = settled
                        ink.addFilter(.blur(radius: (1 - settled) * 6))
                        ink.translateBy(x: 0, y: (1 - settled) * 7)
                        ink.draw(letter, options: .disablesSubpixelQuantization)
                    }
                }
            }
        }
    }
}

/// A swipe to the right that starts anywhere on the message. Scrolling and the sheet keep every other direction.
struct RightSwipe: UIGestureRecognizerRepresentable {
    let enabled: Bool
    /// Without text there is nothing to drag the cursor through, so the swipe may start on it.
    let overCursor: Bool
    let moved: (CGFloat) -> Void
    let ended: (_ distance: CGFloat, _ speed: CGFloat) -> Void

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = PromptPan()
        pan.maximumNumberOfTouches = 1
        pan.delegate = context.coordinator
        return pan
    }

    func updateUIGestureRecognizer(_ pan: UIPanGestureRecognizer, context: Context) {
        pan.isEnabled = enabled
        context.coordinator.overCursor = overCursor
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        let distance = max(0, pan.translation(in: pan.view).x)
        switch pan.state {
        case .began, .changed: moved(distance)
        case .ended: ended(distance, pan.velocity(in: pan.view).x)
        case .cancelled, .failed: ended(0, 0)
        default: break
        }
    }

    /// A swipe moves right away. A finger that rests wants the cursor or the Paste menu.
    private final class PromptPan: UIPanGestureRecognizer {
        private var rest: Timer?

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            super.touchesBegan(touches, with: event)
            rest?.invalidate()
            rest = .scheduledTimer(withTimeInterval: 0.3, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated { if self?.state == .possible { self?.state = .failed } }
            }
        }

        override func reset() {
            super.reset()
            rest?.invalidate()
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var overCursor = false

        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard let pan = recognizer as? UIPanGestureRecognizer else { return true }
            let speed = pan.velocity(in: pan.view)
            return speed.x > 0 && speed.x > abs(speed.y) * 1.4
        }

        // Other drags wait until this one knows it is not a swipe. Taps never wait.
        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            overCursor ? !(other is UITapGestureRecognizer) : other is UIPanGestureRecognizer
        }
    }
}
