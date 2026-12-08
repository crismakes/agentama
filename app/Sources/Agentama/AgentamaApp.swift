import AppKit
import SwiftUI

final class AppDelegate: NSObject, NSApplicationDelegate {
    var model: AppModel?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory) // menu bar only, no Dock icon
    }

    func applicationWillTerminate(_ notification: Notification) {
        MainActor.assumeIsolated { model?.stop() }
    }
}

@main
struct AgentamaApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var model = AppModel()

    var body: some Scene {
        MenuBarExtra {
            PanelView()
                .environmentObject(model)
        } label: {
            MenuBarLabel()
                .environmentObject(model)
                .onAppear {
                    delegate.model = model
                    model.start()
                }
        }
        .menuBarExtraStyle(.window)

        Window(t("agentama", "agentama"), id: "board") {
            BoardWindow()
                .environmentObject(model)
                .frame(minWidth: 760, minHeight: 440)
        }
        .defaultSize(width: 980, height: 620)

        Window(t("agentama 设置", "agentama Settings"), id: "settings") {
            SettingsView()
                .environmentObject(model)
                .frame(minWidth: 520, minHeight: 440)
        }
        .defaultSize(width: 580, height: 560)
        .windowResizability(.contentMinSize)

        // `--open panel`: the menu bar panel in a window, to look at it while developing.
        Window("panel", id: "panel") {
            PanelView().environmentObject(model)
        }
        .windowResizability(.contentSize)
    }
}

/// The menu bar icon: what needs the human, or whether agents are working.
struct MenuBarLabel: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        let symbol: String = {
            if case .failed = model.connection { return "exclamationmark.triangle" }
            if model.needsYou > 0 { return "exclamationmark.bubble.fill" }
            if model.anyBusy { return "arrow.triangle.2.circlepath" }
            return "point.3.connected.trianglepath.dotted"
        }()
        HStack(spacing: 3) {
            Image(systemName: symbol)
            if model.needsYou > 0 { Text("\(model.needsYou)") }
        }
        .onAppear {
            model.openWindow = { id in openWindow(id: id) }
            // `--open board` / `--open connect`: open a window at launch (handy while developing)
            let args = CommandLine.arguments
            if let i = args.firstIndex(of: "--task"), i + 1 < args.count, let id = Int(args[i + 1]) { model.selectedTask = id }
            if let i = args.firstIndex(of: "--open"), i + 1 < args.count {
                let id = args[i + 1] == "connect" ? "settings" : args[i + 1]
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                    openWindow(id: id)
                    NSApp.activate(ignoringOtherApps: true)
                }
            }
        }
    }
}
