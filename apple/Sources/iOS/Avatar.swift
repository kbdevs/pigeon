import SwiftUI
import UIKit

/// A sender’s own logo, sized the same way whatever file the brand ships.
struct SenderMark {
    let image: UIImage
    /// The artwork has its own background, so it covers the whole circle.
    var fills = false
    var onDark = false
    var scale: CGFloat = 1
    var offset = CGSize.zero

    init?(_ data: Data) {
        guard let image = UIImage(data: data), let source = image.cgImage else { return nil }
        self.image = image
        let side = 64
        guard let context = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                                      space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.interpolationQuality = .high
        let fit = CGFloat(side) / CGFloat(max(source.width, source.height))
        let size = CGSize(width: CGFloat(source.width) * fit, height: CGFloat(source.height) * fit)
        context.draw(source, in: CGRect(x: (CGFloat(side) - size.width) / 2, y: (CGFloat(side) - size.height) / 2,
                                        width: size.width, height: size.height))
        guard let pixels = context.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
        func alpha(_ x: Int, _ y: Int) -> Int { Int(pixels[(y * side + x) * 4 + 3]) }
        // Anything that would vanish on a white circle is margin, not artwork.
        func white(_ x: Int, _ y: Int) -> Bool {
            let at = (y * side + x) * 4
            return Int(min(pixels[at], pixels[at + 1], pixels[at + 2])) + 255 - Int(pixels[at + 3]) > 238
        }

        var solid = 0, visible = 0
        for y in 0..<side { for x in 0..<side { if alpha(x, y) > 60 { solid += 1; if !white(x, y) { visible += 1 } } } }
        guard solid > 0 else { return nil }
        onDark = visible * 20 < solid && solid < side * side * 9 / 10   // A white logo made for a dark page.
        func art(_ x: Int, _ y: Int) -> Bool { onDark ? alpha(x, y) > 60 : !white(x, y) }

        let edge = (side / 5)..<(side * 4 / 5)
        // Three painted sides are enough. A gradient often fades to white on the fourth.
        let sides = [edge.filter { art($0, 1) }, edge.filter { art($0, side - 2) }, edge.filter { art(1, $0) }, edge.filter { art(side - 2, $0) }]
        if sides.filter({ $0.count * 10 >= edge.count * 7 }).count >= 3 {
            fills = true
            return
        }

        var left = side, right = 0, top = side, bottom = 0
        for y in 0..<side { for x in 0..<side where art(x, y) {
            left = min(left, x); right = max(right, x); top = min(top, y); bottom = max(bottom, y)
        } }
        guard right >= left, bottom >= top else { return }
        let center = CGPoint(x: Double(left + right + 1) / 2, y: Double(top + bottom + 1) / 2)
        var reach = 0.0
        for y in top...bottom { for x in left...right where art(x, y) {
            reach = max(reach, hypot(Double(x) + 0.5 - center.x, Double(y) + 0.5 - center.y))
        } }
        let half = Double(max(right - left, bottom - top) + 1) / 2
        // Round badges touch the circle. Other logos keep their corners inside it.
        let target = reach < half * 1.08 ? 0.5 : 0.46
        scale = min(max(target * Double(side) / max(reach, 1), 0.6), 2.4)
        offset = CGSize(width: (0.5 - center.x / Double(side)) * scale, height: (0.5 - center.y / Double(side)) * scale)
    }
}

/// Logos already loaded, shared by every message from the same company.
@MainActor
final class SenderMarks {
    static let shared = SenderMarks()
    private var known: [String: SenderMark?] = [:]
    private var loading: [String: Task<SenderMark?, Never>] = [:]

    static func name(path: String, address: String?) -> String {
        guard path.hasPrefix("/api/"), let domain = address?.split(separator: "@").last else { return path }
        return domain.lowercased()
    }

    subscript(name: String) -> SenderMark?? { known[name] }

    func load(_ name: String, path: String, model: MailModel) async -> SenderMark? {
        if let mark = known[name] { return mark }
        if let task = loading[name] { return await task.value }
        let task = Task { await model.senderIconData(path: path).flatMap(SenderMark.init) }
        loading[name] = task
        let mark = await task.value
        loading[name] = nil
        known[name] = .some(mark)
        return mark
    }
}

struct Avatar: View {
    let model: MailModel
    let path: String?
    let address: String?
    let name: String
    @State private var loaded: SenderMark?
    @State private var missing = false
    @ScaledMetric private var side: CGFloat

    init(model: MailModel, path: String?, address: String?, name: String, size: CGFloat = 40) {
        self.model = model
        self.path = path
        self.address = address
        self.name = name
        _side = ScaledMetric(wrappedValue: size, relativeTo: .body)
    }

    var body: some View {
        let mark = loaded ?? key.flatMap { SenderMarks.shared[$0] ?? nil }
        Circle().fill(mark == nil || mark?.onDark == true ? Color.control : .white)
            .overlay {
                if let mark {
                    Image(uiImage: mark.image).resizable().interpolation(.high).scaledToFit()
                        .scaleEffect(mark.scale)
                        .offset(x: mark.offset.width * side, y: mark.offset.height * side)
                } else if path == nil || missing {
                    if let initials = Self.initials(name) {
                        Text(initials).font(.pigeon(size: side * 0.36, weight: .medium)).foregroundStyle(.ink2)
                    } else {
                        Image(systemName: "envelope.fill").font(.system(size: side * 0.36)).foregroundStyle(.ink3)
                    }
                }
            }
            .clipShape(Circle())
            .frame(width: side, height: side)
            .accessibilityHidden(true)
            .task(id: key) {
                loaded = nil
                missing = false
                guard let key, let path else { return }
                let mark = await SenderMarks.shared.load(key, path: path, model: model)
                guard !Task.isCancelled else { return }
                loaded = mark
                missing = mark == nil
            }
    }

    private var key: String? { path.map { SenderMarks.name(path: $0, address: address) } }

    static func initials(_ name: String) -> String? {
        let words = name.split { !$0.isLetter && !$0.isNumber && $0 != "'" && $0 != "’" }
        guard let first = words.first?.first else { return nil }
        guard !name.contains("@"), words.count > 1, let last = words.last?.first else { return first.uppercased() }
        return first.uppercased() + last.uppercased()
    }
}
