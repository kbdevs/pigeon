import SwiftUI

extension Font {
    // Lexend has a larger x-height than the system font at the same point size.
    static func pigeon(_ style: TextStyle, weight: Weight? = nil) -> Font {
        #if os(iOS)
        let size: CGFloat = switch style {
        case .largeTitle: 32
        case .title: 26
        case .title2: 21
        case .title3: 19
        case .body, .headline: 16
        case .callout: 15
        case .subheadline: 14
        case .footnote: 13
        case .caption: 12
        case .caption2: 11
        @unknown default: 16
        }
        let face = switch weight ?? (style == .headline ? .semibold : .regular) {
        case .bold: "Lexend-Bold"
        case .semibold: "Lexend-SemiBold"
        case .medium: "Lexend-Medium"
        default: "Lexend-Regular"
        }
        return .custom(face, size: size, relativeTo: style)
        #else
        return .system(style, weight: weight)
        #endif
    }
}

#if os(iOS)
import UIKit

@MainActor
func configureMailTypography() {
    let bar = UINavigationBar.appearance()
    if let large = UIFont(name: "Lexend-Bold", size: 32) {
        bar.largeTitleTextAttributes = [.font: UIFontMetrics(forTextStyle: .largeTitle).scaledFont(for: large)]
    }
    if let title = UIFont(name: "Lexend-SemiBold", size: 16) {
        bar.titleTextAttributes = [.font: UIFontMetrics(forTextStyle: .headline).scaledFont(for: title)]
    }
    if let search = UIFont(name: "Lexend-Regular", size: 16) {
        UITextField.appearance(whenContainedInInstancesOf: [UISearchBar.self]).font =
            UIFontMetrics(forTextStyle: .body).scaledFont(for: search)
    }
}
#endif
