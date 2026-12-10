import AppKit
import SwiftUI

/// Owns the model, the menu bar item and the windows. agentama draws all of them itself (MetalUI), so they
/// are AppKit windows hosting SwiftUI rather than SwiftUI scenes: a hidden title bar, the page edge to edge,
/// and a menu bar panel with no system frame around it.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let model = AppModel()
    private var statusBar: StatusBarController?
    private var windows: [String: NSWindow] = [:]

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory) // menu bar only, no Dock icon
        model.openWindow = { [weak self] id in self?.open(id) }
        statusBar = StatusBarController(model: model)
        model.closePanel = { [weak self] in self?.statusBar?.close() }
        model.start()

        // `--open board|settings|panel|menu` opens a window at launch, `--task <id>` selects a task,
        // `--appearance light|dark` forces one (handy while developing).
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--appearance"), i + 1 < args.count {
            NSApp.appearance = NSAppearance(named: args[i + 1] == "dark" ? .darkAqua : .aqua)
        }
        if let i = args.firstIndex(of: "--task"), i + 1 < args.count, let id = Int(args[i + 1]) { model.selectedTask = id }
        if let i = args.firstIndex(of: "--open"), i + 1 < args.count {
            let id = args[i + 1] == "connect" ? "settings" : args[i + 1]
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                if id == "menu" { self.statusBar?.toggle() } else { self.open(id) }
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        model.stop()
    }

    /// Opens (or brings forward) the board, the settings, or the panel in a window (`panel`, for development).
    func open(_ id: String) {
        if let w = windows[id] {
            w.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let root: AnyView
        let size: NSSize
        let title: String
        switch id {
        case "board":
            root = AnyView(BoardWindow())
            size = NSSize(width: 1120, height: 780)
            title = "agentama"
        case "settings":
            root = AnyView(SettingsView())
            size = NSSize(width: 620, height: 600)
            title = t("agentama 设置", "agentama Settings")
        case "panel":
            root = AnyView(ZStack { PageBackground(); PanelChrome() })
            size = NSSize(width: 380, height: 520)
            title = "panel"
        default:
            return
        }
        let host = NSHostingController(rootView: HostedScene(root.environmentObject(model)))
        host.sizingOptions = id == "panel" ? [.preferredContentSize] : [.minSize]
        let w = NSWindow(contentViewController: host)
        w.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
        w.titlebarAppearsTransparent = true
        w.titleVisibility = .hidden
        w.title = title
        w.isReleasedWhenClosed = false
        w.setContentSize(size)
        let name = "agentama.window.\(id)"
        if !w.setFrameUsingName(name) { w.center() }
        w.setFrameAutosaveName(name)
        windows[id] = w
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        // No control starts focused (with keyboard navigation on, the first key would wear a focus ring); Tab still moves.
        DispatchQueue.main.async { w.makeFirstResponder(nil) }
    }
}

@main
struct AgentamaApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        // No scene of its own: the windows are the delegate's. ⌘, opens agentama's settings window.
        Settings { EmptyView() }
            .commands {
                CommandGroup(replacing: .appSettings) {
                    Button(t("设置…", "Settings…")) { delegate.open("settings") }.keyboardShortcut(",")
                }
            }
    }
}
