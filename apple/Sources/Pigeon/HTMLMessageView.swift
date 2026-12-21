import SwiftUI
import WebKit

#if os(iOS)
typealias WebViewRepresentable = UIViewRepresentable
#else
typealias WebViewRepresentable = NSViewRepresentable
#endif

struct HTMLMessageView: WebViewRepresentable {
    let message: MailHTML
    @Binding var height: CGFloat
    @Binding var failed: Bool
    @Environment(\.openURL) private var openURL

    init(message: MailHTML, height: Binding<CGFloat>, failed: Binding<Bool>) {
        self.message = message
        _height = height
        _failed = failed
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    #if os(iOS)
    func makeUIView(context: Context) -> WKWebView { makeView(context.coordinator) }
    func updateUIView(_ view: WKWebView, context: Context) {}
    #else
    func makeNSView(context: Context) -> WKWebView { makeView(context.coordinator) }
    func updateNSView(_ view: WKWebView, context: Context) {}
    #endif

    private func makeView(_ coordinator: Coordinator) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let controller = configuration.userContentController
        controller.add(coordinator, contentWorld: .defaultClient, name: "size")
        // Only this isolated script measures the message. Email scripts cannot run.
        controller.addUserScript(WKUserScript(source: Self.measure, injectionTime: .atDocumentEnd,
                                               forMainFrameOnly: true, in: .defaultClient))
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = coordinator
        view.allowsLinkPreview = false
        #if os(iOS)
        view.scrollView.isScrollEnabled = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.isOpaque = false
        view.backgroundColor = .white
        #endif
        view.loadHTMLString(message.document, baseURL: nil)
        return view
    }

    // Fit rigid desktop newsletters after normal responsive CSS has run.
    private static let measure = """
    const body = document.body;
    function measure() {
      const width = document.documentElement.clientWidth;
      if (!width) return;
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
        window.webkit.messageHandlers.size.postMessage(height);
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
            guard message.frameInfo.isMainFrame, let height = message.body as? Double else { return }
            guard height.isFinite, height > 0, height <= 150_000 else {
                parent.failed = true
                return
            }
            if parent.height != height { parent.height = height }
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
