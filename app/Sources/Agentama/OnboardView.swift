import AppKit
import MetalUI
import SwiftUI

/// One-click setup: the apps agentama found on this Mac, each with a Connect button that adds the agent, gives the
/// app agentama's tools and writes agentama's instructions where all its conversations read them.
struct OnboardView: View {
    @EnvironmentObject var model: AppModel
    @State private var apps: [AppSetup] = []
    @State private var loading = true
    @State private var working: Set<String> = []
    @State private var note: String?
    @State private var error: String?
    @State private var confirmDisconnect: AppSetup?
    @State private var adding = false
    @State private var editing: String?

    /// Agents added by hand (not one of the apps above).
    private var others: [AgentInfo] {
        let mine = Set(apps.compactMap(\.agent))
        return model.agents.filter { !mine.contains($0.id) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: MetalSettingsMetrics.sectionGap) {
            MetalGroup(t("应用", "Apps")) {
                if loading && apps.isEmpty {
                    Waiting(text: t("正在检测…", "Detecting…")).frame(maxWidth: .infinity).padding(MetalSpace.s16)
                }
                ForEach(Array(apps.enumerated()), id: \.element.id) { i, a in
                    if i > 0 { GroupRule() }
                    row(a)
                }
            } footer: {
                VStack(alignment: .leading, spacing: MetalSpace.s6) {
                    Text(t("接入后，agentama 会装好它的工具，并把用法说明写到这个应用所有对话都会读的地方。断开只删掉 agentama 写的内容。",
                           "Connecting installs agentama's tools and puts its instructions where every conversation of the app reads them. Disconnecting removes only what agentama wrote."))
                    if let note { Text(note).foregroundStyle(Tint.green) }
                    if let error { Text(error).foregroundStyle(Tint.red).textSelection(.enabled) }
                }
            }

            if !others.isEmpty {
                MetalGroup(t("手动添加的", "Added by hand")) {
                    ForEach(Array(others.enumerated()), id: \.element.id) { i, a in
                        if i > 0 { GroupRule() }
                        otherRow(a)
                    }
                }
            }

            HStack(spacing: MetalSpace.s8) {
                MetalButton(t("手动添加…", "Add by Hand…"), icon: .plus) { adding = true }
                Spacer()
                MetalIconButton(t("重新检测", "Detect again"), icon: .retry) { Task { await load() } }
                    .help(t("重新检测", "Detect again"))
                if apps.contains(where: { $0.installed && !$0.connected }) {
                    MetalButton(t("全部接入", "Connect All"), cap: .primary) { Task { await connectAll() } }
                        .disabled(!working.isEmpty)
                }
            }
        }
        // Again once the service answers: the window may have opened while it was still starting.
        .task(id: model.connection == .connected) { await load() }
        .metalAlertDialog(
            t("断开 \(Labels.app(confirmDisconnect?.app ?? ""))？", "Disconnect \(Labels.app(confirmDisconnect?.app ?? ""))?"),
            message: t("会删掉 agentama 写进去的工具配置和说明，并移除这个 agent；它还没完成的任务会标记为失败。你自己的内容不受影响。",
                       "Removes the tool entry and instructions agentama wrote, and the agent; its open tasks are marked failed. Your own content stays."),
            isPresented: Binding(get: { confirmDisconnect != nil }, set: { if !$0 { confirmDisconnect = nil } }),
            confirm: t("断开", "Disconnect"), cancel: t("取消", "Cancel")
        ) {
            if let a = confirmDisconnect { Task { await disconnect(a.app) } }
        }
        .sheet(isPresented: $adding) {
            SheetFrame(close: { adding = false }) {
                AddAgentView { _ in adding = false }
            }
            .environmentObject(model)
        }
        .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            SheetFrame(close: { editing = nil }) {
                if let id = editing, let a = model.agent(id) {
                    AgentConnectView(agent: a)
                } else {
                    MetalEmptyState(t("这个 agent 已移除。", "This agent was removed."), icon: .trash)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .environmentObject(model)
        }
    }

    /// One app: its icon, what it is now in one sentence, and a key: Connect, or Disconnect… which asks first (it
    /// removes what agentama wrote and fails the agent's open tasks). Not a switch: MetalUI's switch acts at once,
    /// and "if the change needs confirming, it is not a switch" (AI.md).
    @ViewBuilder
    private func row(_ a: AppSetup) -> some View {
        GroupRow(Labels.app(a.app), detail: detail(a)) {
            AppIcon(app: a.app).opacity(a.installed ? 1 : 0.4)
        } control: {
            if working.contains(a.app) {
                MetalSpinner(size: .small, label: t("处理中", "Working"), showDelay: 0)
            } else if a.connected {
                MetalButton(t("断开…", "Disconnect…"), size: .compact) { confirmDisconnect = a }
            } else if a.installed {
                MetalButton(t("接入", "Connect"), icon: .plus, size: .compact) { Task { await connect(a.app) } }
            }
        }
        if a.app == "codex", a.connected, a.todo.contains("approve-first-call"), let id = a.agent {
            GroupRule()
            GroupRow(t("Codex 调用 agentama 时不再问我", "Codex calls agentama without asking"),
                     detail: t("关掉 Codex 每次调用 agentama 前的确认框。", "Turns off Codex's prompt before each agentama call.")) {
                Color.clear.frame(width: 32, height: 1)
            } control: {
                MetalButton(t("允许", "Allow"), icon: .check, size: .compact) { Task { await allowTools(id) } }
            }
        }
    }

    private func otherRow(_ a: AgentInfo) -> some View {
        GroupRow(a.id, detail: "\(Labels.app(a.app)) · \(Labels.status(a.status))") {
            AppIcon(app: a.app)
        } control: {
            MetalButton(t("设置…", "Settings…"), size: .compact) { editing = a.id }
        }
    }

    /// What it is now, then what is left to do, in one or two short sentences.
    private func detail(_ a: AppSetup) -> String {
        if !a.installed { return t("没检测到这个应用。", "Not found on this Mac.") }
        if a.connected {
            let now = a.live ? t("已接入。", "Connected.") : t("已接入，等它第一次调用 agentama。", "Connected; waiting for its first agentama call.")
            let todo = a.todo.filter { !(a.app == "codex" && $0 == "approve-first-call") }.map { todoText($0, app: a.app) }
            return ([now] + todo).joined(separator: " ")
        }
        if a.agent != nil { return t("没接完，再点一次接入。", "Not finished; click Connect again.") }
        return a.running == true ? t("正在运行，还没接入。", "Running, not connected.") : t("已安装，还没接入。", "Installed, not connected.")
    }

    private func todoText(_ code: String, app: String) -> String {
        switch (code, app) {
        case ("new-session", _):
            return t("新开的 Claude Code 会话才会用上。", "New Claude Code sessions get it.")
        case ("restart-app", "codex"):
            return t("退出并重新打开 Codex 一次，已开着的对话才能用上。", "Quit and reopen Codex once so open conversations get it.")
        case ("approve-first-call", "codex"):
            return t("Codex 调用 agentama 前会请你点允许。", "Codex asks before it calls agentama.")
        case ("approve-first-call", _):
            return t("每个对话第一次调用 agentama 时，点一次允许。", "Each conversation asks once, at its first agentama call.")
        default:
            return code
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            apps = try await model.client.onboard()
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func connect(_ app: String) async {
        working.insert(app)
        defer { working.remove(app) }
        do {
            try await model.client.connectApp(app)
            error = nil
        } catch {
            self.error = "\(Labels.app(app)): \(error.localizedDescription)"
        }
        await load()
        await model.refresh()
    }

    private func connectAll() async {
        for a in apps where a.installed && !a.connected { await connect(a.app) }
    }

    private func disconnect(_ app: String) async {
        working.insert(app)
        defer { working.remove(app) }
        do {
            try await model.client.disconnectApp(app)
            error = nil
        } catch {
            self.error = "\(Labels.app(app)): \(error.localizedDescription)"
        }
        await load()
        await model.refresh()
    }

    private func allowTools(_ agent: String) async {
        do {
            _ = try await model.client.allowTools(agent)
            note = t("已设置。退出并重新打开 Codex 后生效。", "Done. Takes effect after you quit and reopen Codex.")
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// The app's own icon, found by its bundle id; a MetalUI glyph when it is not installed.
struct AppIcon: View {
    let app: String
    var size: CGFloat = 32

    private static let bundles = [
        "claude-code": ["com.anthropic.claudefordesktop"],
        "codex": ["com.openai.codex", "com.openai.chat"],
        "antigravity": ["com.google.antigravity"],
    ]

    var body: some View {
        if let url = (Self.bundles[app] ?? []).lazy.compactMap({ NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }).first {
            Image(nsImage: NSWorkspace.shared.icon(forFile: url.path)).resizable().frame(width: size, height: size)
        } else {
            MetalIcon(app == "other" ? .more : .group, size: size * 0.7).ink(.tertiary).frame(width: size, height: size)
        }
    }
}
