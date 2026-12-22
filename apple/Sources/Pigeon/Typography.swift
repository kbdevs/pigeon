import SwiftUI

extension Font {
    // Lexend has a larger x-height than the system font at the same point size.
    static func pigeon(_ style: TextStyle, weight: Weight? = nil) -> Font {
        #if os(iOS)
        let size: CGFloat = switch style {
        case .largeTitle: 34
        case .title: 27
        case .title2: 23
        case .title3: 19
        case .body, .headline: 16
        case .callout: 15
        case .subheadline: 14
        case .footnote: 13
        case .caption: 12
        case .caption2: 11
        @unknown default: 16
        }
        return .custom(face(weight ?? (style == .headline ? .semibold : .regular)), size: size, relativeTo: style)
        #else
        return .system(style, weight: weight)
        #endif
    }

    #if os(iOS)
    /// For text that follows the size of the shape around it.
    static func pigeon(size: CGFloat, weight: Weight = .regular) -> Font { .custom(face(weight), fixedSize: size) }

    private static func face(_ weight: Weight) -> String {
        switch weight {
        case .bold: "Lexend-Bold"
        case .semibold: "Lexend-SemiBold"
        case .medium: "Lexend-Medium"
        default: "Lexend-Regular"
        }
    }
    #endif
}

#if os(iOS)
import UIKit

@MainActor
func configureMailTypography() {
    let bar = UINavigationBar.appearance()
    if let large = UIFont(name: "Lexend-Bold", size: 34) {
        bar.largeTitleTextAttributes = [.font: UIFontMetrics(forTextStyle: .largeTitle).scaledFont(for: large)]
    }
    if let title = UIFont(name: "Lexend-SemiBold", size: 16) {
        bar.titleTextAttributes = [.font: UIFontMetrics(forTextStyle: .headline).scaledFont(for: title)]
    }
    if let search = UIFont(name: "Lexend-Regular", size: 16) {
        UITextField.appearance(whenContainedInInstancesOf: [UISearchBar.self]).font =
            UIFontMetrics(forTextStyle: .body).scaledFont(for: search)
    }
    UISearchTextField.appearance().tintColor = .systemBlue   // The cursor, and selected text.
}
#endif
