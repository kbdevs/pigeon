import SwiftUI
import WebKit

#if os(iOS)
typealias WebViewRepresentable = UIViewRepresentable
#else
typealias WebViewRepresentable = NSViewRepresentable
#endif

/// The color a designed message continues with below its last line.
struct Paper: Equatable {
    var red = 1.0, green = 1.0, blue = 1.0

    var color: Color { Color(red: red, green: green, blue: blue) }
    var isLight: Bool { 0.299 * red + 0.587 * green + 0.114 * blue > 0.55 }

    init() {}
    init?(css: String) {
        let parts = css.matches(of: /[\d.]+/).compactMap { Double($0.output) }
        guard css.hasPrefix("rgb"), parts.count >= 3 else { return nil }
        (red, green, blue) = (parts[0] / 255, parts[1] / 255, parts[2] / 255)
    }
}

struct HTMLMessageView: WebViewRepresentable {
    let message: MailHTML
    var showEarlier = true
    @Binding var height: CGFloat
    @Binding var failed: Bool
    var paper: Binding<Paper>?
    @Environment(\.openURL) private var openURL

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    // Starting a WebKit process takes longer than everything else in the reader, so one blank page
    // is always running. Each message still gets its own page and its own private storage.
    private static var spare: WKWebView?

    static func prepare() {
        guard spare == nil else { return }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 700), configuration: configuration)
        view.loadHTMLString("<!doctype html>", baseURL: nil)
        spare = view
    }

    private static func page() -> WKWebView {
        prepare()
        let view = spare!
        spare = nil
        Task {
            try? await Task.sleep(for: .seconds(1))
            prepare()
        }
        return view
    }

    #if os(iOS)
    func makeUIView(context: Context) -> WKWebView { makeView(context.coordinator) }
    func updateUIView(_ view: WKWebView, context: Context) {}
    #else
    func makeNSView(context: Context) -> WKWebView { makeView(context.coordinator) }
    func updateNSView(_ view: WKWebView, context: Context) {}
    #endif

    private func makeView(_ coordinator: Coordinator) -> WKWebView {
        let view = Self.page()
        let controller = view.configuration.userContentController
        controller.add(coordinator, contentWorld: .defaultClient, name: "size")
        // Only this isolated script measures the message. Email scripts cannot run.
        controller.addUserScript(WKUserScript(source: Self.measure, injectionTime: .atDocumentEnd,
                                               forMainFrameOnly: true, in: .defaultClient))
        view.navigationDelegate = coordinator
        view.allowsLinkPreview = false
        #if os(iOS)
        view.scrollView.isScrollEnabled = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.isOpaque = false
        view.backgroundColor = .white
        view.tintColor = .systemBlue   // Selected text. The app’s near-white vanishes on a white email.
        #endif
        view.loadHTMLString(message.document(showEarlier: showEarlier), baseURL: nil)
        return view
    }

    // Fit rigid desktop newsletters after normal responsive CSS has run.
    private static let measure = """
    const body = document.body;
    let placed = false;
    // A letter without a layout has no margin of its own.
    function touchesEdge() {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT), range = document.createRange();
      for (let node, seen = 0; seen < 60 && (node = walker.nextNode());) {
        if (!node.data.trim()) continue;
        range.selectNodeContents(node);
        const box = range.getBoundingClientRect();
        if (!box.width) continue;
        if (box.left < 8) return true;
        seen++;
      }
      return false;
    }
    // The color at the bottom edge continues below a short message.
    function paper() {
      const bottom = body.getBoundingClientRect().bottom;
      for (let el = document.elementFromPoint(1, Math.max(0, bottom - 1)) || body; el; el = el.parentElement) {
        const color = getComputedStyle(el).backgroundColor;
        if (color !== "transparent" && !color.endsWith(", 0)")) return color;
      }
      return "rgb(255, 255, 255)";
    }
    function measure() {
      const width = document.documentElement.clientWidth;
      if (!width) return;
      if (!placed) {
        placed = true;
        if (touchesEdge()) body.style.padding = "20px 18px 28px";
      }
      body.style.zoom = 1;
      if (body.scrollWidth > width + 1) {
        for (const element of body.querySelectorAll("table, div, td, img")) {
          if (element.offsetWidth > width) {
            element.style.setProperty("min-width", "0", "important");
            element.style.setProperty("width", "100%", "important");
          }
        }
      }
      const contentWidth = Math.max(body.scrollWidth, body.getBoundingClientRect().width);
      if (contentWidth > width + 1) body.style.zoom = width / contentWidth;
      const height = Math.ceil(Math.max(body.getBoundingClientRect().bottom,
          body.scrollHeight * Number(body.style.zoom) + body.getBoundingClientRect().top));
      if (height || !Array.from(document.images).some(image => !image.complete)) {
        window.webkit.messageHandlers.size.postMessage({ height, paper: paper() });
      }
    }
    new ResizeObserver(measure).observe(body);
    window.addEventListener('resize', measure);
    document.addEventListener('load', measure, true);
    document.addEventListener('error', measure, true);
    measure();
    """

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        private let parent: HTMLMessageView
        init(_ parent: HTMLMessageView) { self.parent = parent }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let report = message.body as? [String: Any],
                  let height = report["height"] as? Double else { return }
            guard height.isFinite, height > 0, height <= 150_000 else {
                parent.failed = true
                return
            }
            if parent.height != height { parent.height = height }
            if let css = report["paper"] as? String, let color = Paper(css: css), parent.paper?.wrappedValue != color {
                parent.paper?.wrappedValue = color
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
            if action.navigationType == .other, action.targetFrame?.isMainFrame == true,
               action.request.url?.absoluteString == "about:blank" {
                decisionHandler(.allow)
                return
            }
            decisionHandler(.cancel)
            if action.navigationType == .linkActivated, action.sourceFrame.isMainFrame,
               let link = action.request.url, let target = parent.message.destination(for: link) {
                parent.openURL(target)
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            parent.failed = true
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            parent.failed = true
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { parent.failed = true }
    }
}
