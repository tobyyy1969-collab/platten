// BulldogBeats als Mac-App: zeigt die Web-App und steuert für Spotify-Titel die Spotify-App auf dem Mac.
// Die Steuerung läuft lokal über AppleScript und kostet kein Spotify-Kontingent (web/js/spotify.js, Modus „mac“).
import Cocoa
import WebKit

let home = URL(string: "https://plexroon.tailf302bf.ts.net/")!
let loginHosts: Set<String> = ["accounts.spotify.com", "challenge.spotify.com", "login.tidal.com", "auth.tidal.com"]

final class SpotifyBridge: NSObject, WKScriptMessageHandlerWithReply {
    private let bundle = "com.spotify.client"
    private var app: NSRunningApplication? { NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first }
    weak var window: NSWindow?
    private var guardTimer: Timer?
    private var guardEnd = Date.distantPast
    private var before: NSRunningApplication?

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
            launch { ok in
                guard ok else { reply(["error": "Die Spotify-App ist auf diesem Mac nicht installiert.", "code": "missing"], nil); return }
                // Die Lautstärke bleibt, wie sie in Spotify steht. Nur der Regler in BulldogBeats ändert sie („volume“).
                self.keepBehind()
                let res = self.run("play track \"\(uri)\"").1
                if self.guardTimer?.isValid == true { self.guardEnd = Date().addingTimeInterval(2.8) }
                reply(res, nil)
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
        keepBehind(6)
        NSWorkspace.shared.openApplication(at: url, configuration: cfg) { _, err in
            // Spotify nimmt Befehle erst an, wenn es sich angemeldet hat
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { done(err == nil) }
        }
    }

    /// „play track“ holt Spotify ungefragt nach vorn (bekannter Fehler seit Spotify 1.2.31, kommt etwas verzögert). Lief
    /// BulldogBeats im Vollbild, schaltet macOS dabei auf den normalen Schreibtisch um. Einmal zurückholen reicht nicht
    /// (am Mac gemessen, 30.12.2026), darum kurz aufpassen: Spotify ausblenden und so oft nach vorn, bis es dabei bleibt.
    /// War Spotify schon vorn, bleibt es dort.
    private func keepBehind(_ seconds: TimeInterval = 2.8) {
        guardTimer?.invalidate()
        let front = NSWorkspace.shared.frontmostApplication
        // Schnelles Weiterklicken: Kam Spotify nur durch den Start davor nach vorn, gilt weiter die App von vorher
        if front?.bundleIdentifier != bundle { before = front } else if Date() > guardEnd { return }
        guard let back = before else { return }
        let ours = back == NSRunningApplication.current
        let begin = Date()
        guardEnd = begin.addingTimeInterval(seconds)
        var tries = 0, came = false, calmSince = begin
        let t = Timer(timeInterval: 0.03, repeats: true) { [weak self] t in
            guard let self, Date() < self.guardEnd, tries < 40, !self.userActed(since: begin) else { t.invalidate(); return }
            let spotify = self.app
            let spotifyFront = spotify?.isActive == true
            if spotifyFront { came = true; spotify?.hide() }
            // Ein anderes Programm vorn oder der falsche Schreibtisch zählt erst, nachdem Spotify sich vorgedrängt hat
            let away = spotifyFront || (ours && came && (!NSApp.isActive || self.window?.isOnActiveSpace == false))
            if away {
                tries += 1
                calmSince = Date()
                if ours { NSApp.activate(ignoringOtherApps: true); self.window?.makeKeyAndOrderFront(nil) } else { back.activate() }
            } else if came && Date().timeIntervalSince(calmSince) > 1 { t.invalidate() }
        }
        RunLoop.main.add(t, forMode: .common)
        guardTimer = t
    }

    /// Klick oder Taste seit dem Start: Dann wechselt der Benutzer vielleicht selbst die App, nicht dagegen arbeiten.
    private func userActed(since begin: Date) -> Bool {
        let past = Date().timeIntervalSince(begin) - 0.6 // der zweite Klick eines Doppelklicks zählt nicht
        return [CGEventType.leftMouseDown, .keyDown].contains { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) < past }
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

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
  var window: NSWindow!
  var web: WKWebView!
  var popups: [NSWindow] = []
  let spotifyBridge = SpotifyBridge()
  var inLogin = false
  var activity: NSObjectProtocol?
  var openExternal: (URL) -> Void = { NSWorkspace.shared.open($0) }

  func applicationDidFinishLaunching(_ note: Notification) {
    buildMenu()
    // Verdeckt oder minimiert muss der nächste Titel trotzdem pünktlich starten
    activity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Musikwiedergabe")
    let c = WKWebViewConfiguration()
    c.websiteDataStore = .default()
    c.mediaTypesRequiringUserActionForPlayback = []
    c.allowsAirPlayForMediaPlayback = true
    c.applicationNameForUserAgent = "Version/27.0 Safari/605.1.15"
    c.preferences.isElementFullscreenEnabled = true
    // Musik soll auch bei verdecktem Fenster ungebremst weiterlaufen
    if #available(macOS 14.0, *) { c.preferences.inactiveSchedulingPolicy = .none }
    c.userContentController.addScriptMessageHandler(spotifyBridge, contentWorld: .page, name: "spotifyMac")

    web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1400, height: 900), configuration: c)
    web.navigationDelegate = self
    web.uiDelegate = self
    web.allowsBackForwardNavigationGestures = true
    web.underPageBackgroundColor = .windowBackgroundColor
    let zoom = UserDefaults.standard.double(forKey: "zoom")
    if zoom > 0 { web.pageZoom = zoom }

    window = NSWindow(contentRect: web.frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "BulldogBeats"
    spotifyBridge.window = window
    window.contentView = web
    window.minSize = NSSize(width: 480, height: 400)
    window.isReleasedWhenClosed = false
    window.collectionBehavior.insert(.fullScreenPrimary)
    window.tabbingMode = .disallowed
    window.delegate = self
    window.center()
    window.setFrameAutosaveName("Hauptfenster")
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(web)
    web.load(URLRequest(url: home))
    NSApp.activate(ignoringOtherApps: true)
  }

  // Rotes Kreuz versteckt nur das Fenster, die Musik läuft weiter. Klick aufs Dock-Symbol holt es zurück.
  func applicationShouldTerminateAfterLastWindowClosed(_ a: NSApplication) -> Bool { false }
  func applicationShouldHandleReopen(_ a: NSApplication, hasVisibleWindows: Bool) -> Bool {
    window.makeKeyAndOrderFront(nil); return true
  }
  func applicationSupportsSecureRestorableState(_ a: NSApplication) -> Bool { true }
  func windowWillClose(_ n: Notification) {
    if let w = n.object as? NSWindow, w !== window {
      DispatchQueue.main.async { self.popups.removeAll { $0 === w } }
    }
  }

  // MARK: Wohin mit Links
  func isOwn(_ u: URL?) -> Bool { u?.host?.lowercased() == home.host }

  func webView(_ v: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler done: @escaping (WKNavigationActionPolicy) -> Void) {
    guard v === web, let u = a.request.url, let target = a.targetFrame, target.isMainFrame else { return done(.allow) }
    let scheme = u.scheme?.lowercased() ?? ""
    if ["about", "blob", "data"].contains(scheme) { return done(.allow) }
    guard scheme == "https" || scheme == "http" else {
      if ["mailto", "spotify", "tidal"].contains(scheme), a.navigationType == .linkActivated { openExternal(u) }
      return done(.cancel)
    }
    if isOwn(u) { inLogin = false; return done(.allow) }
    if loginHosts.contains(u.host?.lowercased() ?? "") { inLogin = true; return done(.allow) }
    // Während einer Anmeldung (z. B. Spotify über Google oder Apple) alles im Fenster lassen
    if inLogin { return done(.allow) }
    openExternal(u)
    done(.cancel)
  }

  func webView(_ v: WKWebView, createWebViewWith c: WKWebViewConfiguration, for a: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    guard let u = a.request.url else { return nil }
    let http = ["https", "http"].contains(u.scheme?.lowercased() ?? "")
    if a.request.httpMethod?.uppercased() == "POST" && http {
      // Formularsuche (Offizielle Deutsche Charts): kann nicht an den Standardbrowser übergeben werden
      let p = WKWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 800), configuration: c)
      p.uiDelegate = self
      p.navigationDelegate = self
      let w = NSWindow(contentRect: p.frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
      w.title = u.host ?? "BulldogBeats"
      w.contentView = p
      w.isReleasedWhenClosed = false
      w.delegate = self
      w.center()
      w.makeKeyAndOrderFront(nil)
      popups.append(w)
      return p
    }
    if v === web && http && (isOwn(u) || inLogin) { v.load(a.request) }
    else if http || ["mailto", "spotify", "tidal"].contains(u.scheme?.lowercased() ?? "") { openExternal(u) }
    return nil
  }
  func webViewDidClose(_ v: WKWebView) { if v !== web { v.window?.close() } }

  // MARK: Fehler
  func webView(_ v: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) {
    let ns = e as NSError
    if ns.code == NSURLErrorCancelled || ns.domain == "WebKitErrorDomain" || v !== web { return }
    let why = ns.localizedDescription.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
    v.loadHTMLString("""
    <!doctype html><html lang="de"><meta charset="utf-8"><title>BulldogBeats</title>
    <style>:root{color-scheme:light dark}body{font:16px -apple-system;display:grid;place-items:center;height:90vh;text-align:center;background:#F6F0E8;color:#222}
    div{max-width:30em}a{display:inline-block;margin-top:1em;padding:.6em 1.4em;border-radius:9px;background:#b5532a;color:#fff;text-decoration:none}
    small{opacity:.65}@media(prefers-color-scheme:dark){body{background:#141A26;color:#eee}}</style>
    <div><h2>Der Musikserver ist nicht erreichbar</h2>
    <p>Schau nach, ob der Server läuft und Tailscale verbunden ist. Ist NordVPN an, schalte es kurz aus.</p>
    <a href="\(home.absoluteString)">Noch einmal versuchen</a><p><small>\(why)</small></p></div></html>
    """, baseURL: nil)
  }
  func webViewWebContentProcessDidTerminate(_ v: WKWebView) { if v === web { v.load(URLRequest(url: home)) } }

  // MARK: Rückfragen und Dateiauswahl der Seite
  func webView(_ v: WKWebView, runJavaScriptAlertPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler done: @escaping () -> Void) {
    let a = NSAlert(); a.messageText = "BulldogBeats"; a.informativeText = m; a.addButton(withTitle: "OK")
    a.beginSheetModal(for: v.window ?? window) { _ in done() }
  }
  func webView(_ v: WKWebView, runJavaScriptConfirmPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler done: @escaping (Bool) -> Void) {
    let a = NSAlert(); a.messageText = "BulldogBeats"; a.informativeText = m
    a.addButton(withTitle: "OK"); a.addButton(withTitle: "Abbrechen")
    a.beginSheetModal(for: v.window ?? window) { done($0 == .alertFirstButtonReturn) }
  }
  func webView(_ v: WKWebView, runJavaScriptTextInputPanelWithPrompt m: String, defaultText d: String?, initiatedByFrame f: WKFrameInfo, completionHandler done: @escaping (String?) -> Void) {
    let a = NSAlert(); a.messageText = "BulldogBeats"; a.informativeText = m
    let t = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24)); t.stringValue = d ?? ""
    a.accessoryView = t; a.addButton(withTitle: "OK"); a.addButton(withTitle: "Abbrechen")
    a.window.initialFirstResponder = t
    a.beginSheetModal(for: v.window ?? window) { done($0 == .alertFirstButtonReturn ? t.stringValue : nil) }
  }
  func webView(_ v: WKWebView, runOpenPanelWith p: WKOpenPanelParameters, initiatedByFrame f: WKFrameInfo, completionHandler done: @escaping ([URL]?) -> Void) {
    let o = NSOpenPanel()
    o.allowsMultipleSelection = p.allowsMultipleSelection
    o.canChooseDirectories = p.allowsDirectories
    o.canChooseFiles = !p.allowsDirectories
    o.beginSheetModal(for: v.window ?? window) { done($0 == .OK ? o.urls : nil) }
  }

  // MARK: Menü
  @objc func reload(_ s: Any?) { isOwn(web.url) ? _ = web.reload() : goHome(s) }
  @objc func goHome(_ s: Any?) { inLogin = false; window.makeKeyAndOrderFront(nil); web.load(URLRequest(url: home)) }
  @objc func back(_ s: Any?) { web.goBack() }
  @objc func forward(_ s: Any?) { web.goForward() }
  func setZoom(_ z: CGFloat) { web.pageZoom = min(3, max(0.5, z)); UserDefaults.standard.set(Double(web.pageZoom), forKey: "zoom") }
  @objc func zoomIn(_ s: Any?) { setZoom(web.pageZoom + 0.1) }
  @objc func zoomOut(_ s: Any?) { setZoom(web.pageZoom - 0.1) }
  @objc func zoomReset(_ s: Any?) { setZoom(1) }
  @objc func showMain(_ s: Any?) { window.makeKeyAndOrderFront(nil) }

  func buildMenu() {
    let bar = NSMenu()
    func menu(_ title: String) -> NSMenu {
      let i = NSMenuItem(), m = NSMenu(title: title); i.submenu = m; bar.addItem(i); return m
    }
    func add(_ m: NSMenu, _ t: String, _ s: Selector, _ k: String = "", _ mods: NSEvent.ModifierFlags = .command, mine: Bool = false) {
      let i = NSMenuItem(title: t, action: s, keyEquivalent: k); i.keyEquivalentModifierMask = mods
      if mine { i.target = self }
      m.addItem(i)
    }
    let app = menu("BulldogBeats")
    add(app, "Über BulldogBeats", #selector(NSApplication.orderFrontStandardAboutPanel(_:)))
    app.addItem(.separator())
    add(app, "BulldogBeats ausblenden", #selector(NSApplication.hide(_:)), "h")
    add(app, "Andere ausblenden", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option])
    add(app, "Alle einblenden", #selector(NSApplication.unhideAllApplications(_:)))
    app.addItem(.separator())
    add(app, "BulldogBeats beenden", #selector(NSApplication.terminate(_:)), "q")

    let edit = menu("Bearbeiten")
    add(edit, "Widerrufen", Selector(("undo:")), "z")
    add(edit, "Wiederholen", Selector(("redo:")), "z", [.command, .shift])
    edit.addItem(.separator())
    add(edit, "Ausschneiden", #selector(NSText.cut(_:)), "x")
    add(edit, "Kopieren", #selector(NSText.copy(_:)), "c")
    add(edit, "Einsetzen", #selector(NSText.paste(_:)), "v")
    add(edit, "Alles auswählen", #selector(NSText.selectAll(_:)), "a")

    let view = menu("Darstellung")
    add(view, "Neu laden", #selector(reload(_:)), "r", mine: true)
    add(view, "Startseite", #selector(goHome(_:)), "h", [.command, .shift], mine: true)
    add(view, "Zurück", #selector(back(_:)), "[", mine: true)
    add(view, "Vorwärts", #selector(forward(_:)), "]", mine: true)
    view.addItem(.separator())
    add(view, "Vergrößern", #selector(zoomIn(_:)), "+", mine: true)
    add(view, "Verkleinern", #selector(zoomOut(_:)), "-", mine: true)
    add(view, "Originalgröße", #selector(zoomReset(_:)), "0", mine: true)
    view.addItem(.separator())
    add(view, "Vollbild", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])

    let win = menu("Fenster")
    add(win, "BulldogBeats zeigen", #selector(showMain(_:)), "1", mine: true)
    add(win, "Schließen", #selector(NSWindow.performClose(_:)), "w")
    add(win, "Im Dock ablegen", #selector(NSWindow.performMiniaturize(_:)), "m")
    add(win, "Zoomen", #selector(NSWindow.performZoom(_:)))
    NSApp.mainMenu = bar
    NSApp.windowsMenu = win
  }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
