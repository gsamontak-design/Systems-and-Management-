// SAM's Mac window: starts SAM's local server (a bundled Node), shows its screens in a
// native window, and stops the server when the app quits (closing the window keeps it running). Links to other websites open in
// the person's normal browser. Build: see scripts/package-mac.sh.
import Cocoa
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var server: Process?
    private var appURL: URL?
    private var output = ""
    private var logHandle: FileHandle?
    private var quitting = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        // One SAM at a time: a second copy brings the first to the front.
        let mine = Bundle.main.bundleIdentifier ?? "app.sam.desktop"
        let others = NSRunningApplication.runningApplications(withBundleIdentifier: mine)
            .filter { $0 != NSRunningApplication.current }
        if let first = others.first {
            first.activate()
            NSApp.terminate(nil)
            return
        }
        buildMenu()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1320, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "SAM"
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 760, height: 520)
        window.contentView = webView
        window.setFrameAutosaveName("SAM main window")
        if !window.setFrameUsingName("SAM main window") { window.center() }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        showMessage("Starting SAM…", detail: "This takes a few seconds.")
        startServer()
    }

    // Closing the window keeps SAM running, so automations, emails and the browser address
    // (http://127.0.0.1:4100) keep working. Quit SAM (Cmd-Q) stops it.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { showWindow() }
        return true
    }

    @objc private func showWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationWillTerminate(_ notification: Notification) {
        quitting = true
        guard let server = server, server.isRunning else { return }
        server.terminate()  // SIGTERM: SAM closes its database cleanly
        let deadline = Date().addingTimeInterval(5)
        while server.isRunning && Date() < deadline { usleep(50_000) }
        if server.isRunning { kill(server.processIdentifier, SIGKILL) }
    }

    // MARK: The local server

    private func startServer() {
        guard let resources = Bundle.main.resourceURL else { return }
        let node = resources.appendingPathComponent("node")
        let app = resources.appendingPathComponent("app")
        let process = Process()
        process.executableURL = node
        process.arguments = [app.appendingPathComponent("server.mjs").path]
        process.currentDirectoryURL = app
        var env = ProcessInfo.processInfo.environment
        env["SAM_WEB_DIR"] = app.appendingPathComponent("web").path
        env["NODE_ENV"] = "production"
        process.environment = env

        let logs = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/SAM")
        try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        let logFile = logs.appendingPathComponent("sam.log")
        if !FileManager.default.fileExists(atPath: logFile.path) {
            FileManager.default.createFile(atPath: logFile.path, contents: nil)
        }
        logHandle = try? FileHandle(forWritingTo: logFile)
        logHandle?.seekToEndOfFile()
        log("---- SAM started \(Date()) ----\n")

        let out = Pipe()
        let err = Pipe()
        process.standardOutput = out
        process.standardError = err
        out.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let text = String(decoding: handle.availableData, as: UTF8.self)
            if text.isEmpty { return }
            DispatchQueue.main.async { self?.received(text) }
        }
        err.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let text = String(decoding: handle.availableData, as: UTF8.self)
            if text.isEmpty { return }
            DispatchQueue.main.async { self?.received(text) }
        }
        process.terminationHandler = { [weak self] p in
            DispatchQueue.main.async { self?.stopped(code: p.terminationStatus) }
        }
        do {
            try process.run()
            server = process
        } catch {
            showMessage("SAM could not start", detail: error.localizedDescription)
        }
    }

    private func log(_ text: String) {
        if let data = text.data(using: .utf8) { logHandle?.write(data) }
    }

    private func received(_ text: String) {
        log(text)
        output += text
        if output.count > 20_000 { output = String(output.suffix(10_000)) }
        // An update is ready: SAM closes, and a helper puts the new app in place (server/src/updates.ts).
        if output.contains("SAM is closing to update\n") {
            NSApp.terminate(nil)
            return
        }
        guard appURL == nil else { return }
        for line in output.components(separatedBy: "\n") {
            if let range = line.range(of: "SAM is open at ") {
                let address = line[range.upperBound...].trimmingCharacters(in: .whitespaces)
                if let url = URL(string: address) {
                    appURL = url
                    webView.load(URLRequest(url: url))
                }
                return
            }
        }
    }

    private func stopped(code: Int32) {
        if quitting { return }
        log("---- SAM stopped (\(code)) ----\n")
        let tail = output.split(separator: "\n").suffix(8).joined(separator: "\n")
        showMessage(
            "SAM stopped unexpectedly",
            detail: tail.isEmpty ? "Exit code \(code). Details are in ~/Library/Logs/SAM/sam.log." : tail)
    }

    private func showMessage(_ title: String, detail: String) {
        let escape = { (s: String) in
            s.replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;")
        }
        let html = """
            <!doctype html><meta charset="utf-8">
            <style>
            :root { color-scheme: light dark; }
            body { font: 15px -apple-system, system-ui, sans-serif; display: grid;
                   place-items: center; height: 100vh; margin: 0; background: Canvas; color: CanvasText; }
            .box { max-width: 560px; text-align: center; padding: 24px; }
            .logo { width: 56px; height: 56px; border-radius: 14px; background: #1f6f5c; color: white;
                    font: 700 30px/56px -apple-system, system-ui; margin: 0 auto 16px; }
            pre { text-align: left; white-space: pre-wrap; opacity: .75; font-size: 12px; }
            </style>
            <div class="box"><div class="logo">S</div><h2>\(escape(title))</h2>
            <pre>\(escape(detail))</pre></div>
            """
        webView.loadHTMLString(html, baseURL: nil)
    }

    // MARK: Links

    private func isSam(_ url: URL) -> Bool {
        guard let app = appURL else { return url.scheme == "about" }
        return url.scheme == "about" || (url.host == app.host && url.port == app.port)
    }

    func webView(
        _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        if isSam(url) {
            decisionHandler(.allow)
        } else if ["http", "https", "mailto", "tel"].contains(url.scheme) {
            // tel: goes to the app for calls on this Mac, which asks before it calls.
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
        } else {
            decisionHandler(.cancel)
        }
    }

    // Links that open a new window (target=_blank) go to the normal browser.
    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    // Recording a call or visit: SAM's own screens may use the microphone (never the camera), and
    // macOS itself asks the person the first time. No other page gets it.
    func webView(
        _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        let own = origin.host == appURL?.host && origin.port == (appURL?.port ?? 0)
        decisionHandler(own && frame.isMainFrame && type == .microphone ? .grant : .deny)
    }

    // "Choose a file" in the screens opens the Mac's own file window.
    func webView(
        _ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        completionHandler(panel.runModal() == .OK ? panel.urls : nil)
    }

    // Lets the screens ask "Are you sure?" with confirm().
    func webView(
        _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webView(
        _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = message
        alert.runModal()
        completionHandler()
    }

    // MARK: Menus

    @objc private func reload() {
        if let url = appURL { webView.load(URLRequest(url: url)) }
    }

    @objc private func openInBrowser() {
        if let url = appURL { NSWorkspace.shared.open(url) }
    }

    @objc private func openLogs() {
        let logs = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/SAM")
        NSWorkspace.shared.open(logs)
    }

    private func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About SAM", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide SAM", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit SAM", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)

        let viewItem = NSMenuItem()
        let view = NSMenu(title: "View")
        view.addItem(withTitle: "Show SAM Window", action: #selector(showWindow), keyEquivalent: "0").target = self
        view.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r").target = self
        view.addItem(withTitle: "Open in Browser", action: #selector(openInBrowser), keyEquivalent: "b").target = self
        view.addItem(withTitle: "Show Logs", action: #selector(openLogs), keyEquivalent: "").target = self
        view.addItem(.separator())
        view.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "")
        viewItem.submenu = view
        main.addItem(viewItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.miniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu
        main.addItem(windowItem)
        NSApp.windowsMenu = windowMenu
        NSApp.mainMenu = main
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
