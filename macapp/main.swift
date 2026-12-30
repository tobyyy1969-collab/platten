// BulldogBeats als Mac-App: zeigt die Web-App und steuert für Spotify-Titel die Spotify-App auf dem Mac.
// Die Steuerung läuft lokal über AppleScript und kostet kein Spotify-Kontingent (web/js/spotify.js, Modus „mac“).
import AppKit
import WebKit

let home = URL(string: "https://plexroon.tailf302bf.ts.net/")!

final class SpotifyBridge: NSObject, WKScriptMessageHandlerWithReply {
    private let bundle = "com.spotify.client"
    private var app: NSRunningApplication? { NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first }

    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage, replyHandler reply: @escaping (Any?, String?) -> Void) {
        // Nur BulldogBeats selbst darf steuern, keine fremde oder eingebettete Seite
        guard m.frameInfo.isMainFrame, m.frameInfo.securityOrigin.host == home.host, m.frameInfo.securityOrigin.protocol == "https",
              let d = m.body as? [String: Any], let cmd = d["cmd"] as? String else {
            reply(["error": "Nicht erlaubt.", "code": "failed"], nil); return
        }
        switch cmd {
        case "state":
            guard app != nil else { reply(["uri": "", "pos": 0, "dur": 0, "paused": true], nil); return }
            reply(state(), nil)
        case "play":
            guard let uri = d["uri"] as? String, uri.range(of: "^spotify:track:[A-Za-z0-9]{22}$", options: .regularExpression) != nil else {
                reply(["error": "Ungültiger Titel.", "code": "failed"], nil); return
            }
            let vol = max(0, min(100, (d["volume"] as? NSNumber)?.intValue ?? 100))
            launch { ok in
                guard ok else { reply(["error": "Die Spotify-App ist auf diesem Mac nicht installiert.", "code": "missing"], nil); return }
                reply(self.run("set sound volume to \(vol)\nplay track \"\(uri)\"").1, nil)
            }
        case "pause", "resume", "seek", "volume":
            guard app != nil else { reply(["ok": true], nil); return }
            let n = (d[cmd == "seek" ? "sec" : "volume"] as? NSNumber)?.doubleValue ?? 0
            let line: String
            switch cmd {
            case "pause": line = "pause"
            case "resume": line = "play"
            case "seek": line = "set player position to \(Int(max(0, min(n, 86400))))"
            default: line = "set sound volume to \(Int(max(0, min(n, 100))))"
            }
            reply(run(line).1, nil)
        default:
            reply(["error": "Unbekannter Befehl.", "code": "failed"], nil)
        }
    }

    /// Spotify im Hintergrund starten, falls es nicht läuft.
    private func launch(_ done: @escaping (Bool) -> Void) {
        if app != nil { done(true); return }
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { done(false); return }
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = false
        cfg.hides = true
        NSWorkspace.shared.openApplication(at: url, configuration: cfg) { _, err in
            // Spotify nimmt Befehle erst an, wenn es sich angemeldet hat
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { done(err == nil) }
        }
    }

    private func state() -> [String: Any] {
        let (out, res) = run("""
            set s to (player state as string)
            if s is "stopped" then return {s, "", 0, 0}
            return {s, id of current track, (player position * 1000) as integer, duration of current track}
            """)
        guard let out, out.numberOfItems == 4 else { return res["error"] != nil ? res : ["uri": "", "pos": 0, "dur": 0, "paused": true] }
        return ["uri": out.atIndex(2)?.stringValue ?? "",
                "pos": Double(out.atIndex(3)?.int32Value ?? 0) / 1000,
                "dur": Double(out.atIndex(4)?.int32Value ?? 0) / 1000,
                "paused": out.atIndex(1)?.stringValue != "playing"]
    }

    private func run(_ body: String) -> (NSAppleEventDescriptor?, [String: Any]) {
        let src = "with timeout of 5 seconds\ntell application id \"\(bundle)\"\n\(body)\nend tell\nend timeout"
        var err: NSDictionary?
        let out = NSAppleScript(source: src)?.executeAndReturnError(&err)
        guard let err else { return (out, ["ok": true]) }
        if (err[NSAppleScript.errorNumber] as? Int) == -1743 {
            return (nil, ["error": "BulldogBeats darf Spotify noch nicht steuern. Erlaube es unter Systemeinstellungen, Datenschutz & Sicherheit, Automation.", "code": "denied"])
        }
        return (nil, ["error": "Spotify-App: \(err[NSAppleScript.errorMessage] as? String ?? "unbekannter Fehler")", "code": "failed"])
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow!
    private var web: WKWebView!
    private var activity: NSObjectProtocol?

    func applicationDidFinishLaunching(_ n: Notification) {
        // Verdeckt oder minimiert muss der nächste Titel trotzdem pünktlich starten
        activity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Musikwiedergabe")
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .default()
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.preferences.isElementFullscreenEnabled = true
        if #available(macOS 14.0, *) { cfg.preferences.inactiveSchedulingPolicy = .none }
        cfg.userContentController.addScriptMessageHandler(SpotifyBridge(), contentWorld: .page, name: "spotifyMac")
        web = WKWebView(frame: .zero, configuration: cfg)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1360, height: 860),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "BulldogBeats"
        window.isReleasedWhenClosed = false
        window.contentView = web
        window.center()
        window.setFrameAutosaveName("BulldogBeats")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        web.load(URLRequest(url: home))
    }

    func applicationShouldHandleReopen(_ a: NSApplication, hasVisibleWindows v: Bool) -> Bool { window.makeKeyAndOrderFront(nil); return true }

    @objc func reload(_ s: Any?) {
        if web.url?.host == home.host { web.reload() } else { web.load(URLRequest(url: home)) }
    }

    // Eigene Adresse und Spotify-/Tidal-Anmeldung bleiben in der App, alles andere geht an den Standardbrowser
    func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler done: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = a.request.url, a.targetFrame?.isMainFrame ?? true else { done(.allow); return }
        let host = url.host ?? ""
        let login = ["accounts.spotify.com", "challenge.spotify.com", "login.tidal.com", "accounts.google.com", "appleid.apple.com", "www.facebook.com"]
        if a.targetFrame != nil && (host == home.host || login.contains(host) || url.scheme == "about") { done(.allow); return }
        if ["http", "https", "mailto", "spotify", "tidal"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        done(.cancel)
    }

    func webView(_ w: WKWebView, didFailProvisionalNavigation nav: WKNavigation!, withError e: Error) {
        if (e as NSError).code == NSURLErrorCancelled || (e as NSError).code == 102 { return }
        w.loadHTMLString("<body style='font:16px -apple-system;padding:60px'><h2>BulldogBeats ist nicht erreichbar</h2><p>Läuft der Server? Ist NordVPN aus? Danach ⌘R drücken.</p></body>", baseURL: nil)
    }

    func webView(_ w: WKWebView, runOpenPanelWith p: WKOpenPanelParameters, initiatedByFrame f: WKFrameInfo, completionHandler done: @escaping ([URL]?) -> Void) {
        let o = NSOpenPanel()
        o.allowsMultipleSelection = p.allowsMultipleSelection
        o.begin { done($0 == .OK ? o.urls : nil) }
    }
}

func buildMenu(_ d: AppDelegate) -> NSMenu {
    let bar = NSMenu()
    func sub(_ title: String, _ items: [NSMenuItem]) {
        let m = NSMenu(title: title); items.forEach(m.addItem)
        let i = NSMenuItem(); i.submenu = m; bar.addItem(i)
    }
    func item(_ t: String, _ s: Selector, _ k: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
        let i = NSMenuItem(title: t, action: s, keyEquivalent: k); i.keyEquivalentModifierMask = mods; return i
    }
    sub("BulldogBeats", [item("BulldogBeats ausblenden", #selector(NSApplication.hide(_:)), "h"), .separator(),
                         item("BulldogBeats beenden", #selector(NSApplication.terminate(_:)), "q")])
    sub("Bearbeiten", [item("Widerrufen", Selector(("undo:")), "z"), item("Wiederholen", Selector(("redo:")), "z", [.command, .shift]), .separator(),
                       item("Ausschneiden", #selector(NSText.cut(_:)), "x"), item("Kopieren", #selector(NSText.copy(_:)), "c"),
                       item("Einsetzen", #selector(NSText.paste(_:)), "v"), item("Alles auswählen", #selector(NSText.selectAll(_:)), "a")])
    let r = item("Neu laden", #selector(AppDelegate.reload(_:)), "r"); r.target = d
    sub("Darstellung", [r, item("Vollbild", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])])
    sub("Fenster", [item("Im Dock ablegen", #selector(NSWindow.performMiniaturize(_:)), "m"), item("Schließen", #selector(NSWindow.performClose(_:)), "w")])
    return bar
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.mainMenu = buildMenu(delegate)
app.setActivationPolicy(.regular)
app.run()
