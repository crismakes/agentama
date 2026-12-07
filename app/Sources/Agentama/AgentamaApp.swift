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
                .frame(width: 820, height: 540)
        } label: {
            MenuBarLabel()
                .environmentObject(model)
                .onAppear {
                    delegate.model = model
                    model.start()
                }
        }
        .menuBarExtraStyle(.window)

        Window(t("agentama 看板", "agentama board"), id: "board") {
            PanelView()
                .environmentObject(model)
                .frame(minWidth: 820, minHeight: 540)
        }
        .defaultSize(width: 980, height: 640)

        Window(t("接入 agent", "Connect agents"), id: "connect") {
            ConnectView()
                .environmentObject(model)
                .frame(minWidth: 760, minHeight: 520)
        }
        .defaultSize(width: 860, height: 600)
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
                let id = args[i + 1]
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                    openWindow(id: id)
                    NSApp.activate(ignoringOtherApps: true)
                }
            }
        }
    }
}
