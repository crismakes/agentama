import AppKit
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
        Form {
            Section {
                if loading && apps.isEmpty {
                    HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }
                }
                ForEach(apps) { a in row(a) }
            } header: {
                Text(t("应用", "Apps"))
            } footer: {
                VStack(alignment: .leading, spacing: 6) {
                    Text(t("接入后，agentama 会装好它的工具，并把用法说明写到这个应用所有对话都会读的地方。断开只删掉 agentama 写的内容。",
                           "Connecting installs agentama's tools and puts its instructions where every conversation of the app reads them. Disconnecting removes only what agentama wrote."))
                        .foregroundStyle(.secondary)
                    if let note { Text(note).foregroundStyle(.green) }
                    if let error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
                }
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
            }

            if !others.isEmpty {
                Section(t("手动添加的", "Added by hand")) {
                    ForEach(others) { a in otherRow(a) }
                }
            }

            Section {
                HStack {
                    Button(t("手动添加…", "Add by Hand…")) { adding = true }
                    Spacer()
                    Button { Task { await load() } } label: { Image(systemName: "arrow.clockwise") }
                        .buttonStyle(.borderless).help(t("重新检测", "Detect again"))
                    if apps.contains(where: { $0.installed && !$0.connected }) {
                        Button(t("全部接入", "Connect All")) { Task { await connectAll() } }
                            .buttonStyle(.borderedProminent)
                            .disabled(!working.isEmpty)
                    }
                }
            }
        }
        .formStyle(.grouped)
        .task { await load() }
        .confirmationDialog(
            t("断开 \(Labels.app(confirmDisconnect?.app ?? ""))？", "Disconnect \(Labels.app(confirmDisconnect?.app ?? ""))?"),
            isPresented: Binding(get: { confirmDisconnect != nil }, set: { if !$0 { confirmDisconnect = nil } }),
            presenting: confirmDisconnect
        ) { a in
            Button(t("断开", "Disconnect"), role: .destructive) { Task { await disconnect(a.app) } }
        } message: { _ in
            Text(t("会删掉 agentama 写进去的工具配置和说明，并移除这个 agent；它还没完成的任务会标记为失败。你自己的内容不受影响。",
                   "Removes the tool entry and instructions agentama wrote, and the agent; its open tasks are marked failed. Your own content stays."))
        }
        .sheet(isPresented: $adding) {
            VStack(spacing: 0) {
                AddAgentView { _ in adding = false }
                Divider()
                HStack { Spacer(); Button(t("关闭", "Close")) { adding = false }.keyboardShortcut(.cancelAction) }.padding(12)
            }
            .environmentObject(model)
            .frame(width: 600, height: 540)
        }
        .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            VStack(spacing: 0) {
                if let id = editing, let a = model.agent(id) {
                    AgentConnectView(agent: a)
                } else {
                    Text(t("这个 agent 已移除。", "This agent was removed.")).foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                Divider()
                HStack { Spacer(); Button(t("关闭", "Close")) { editing = nil }.keyboardShortcut(.cancelAction) }.padding(12)
            }
            .environmentObject(model)
            .frame(width: 600, height: 540)
        }
    }

    @ViewBuilder
    private func row(_ a: AppSetup) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                AppIcon(app: a.app).opacity(a.installed ? 1 : 0.4)
                VStack(alignment: .leading, spacing: 1) {
                    Text(Labels.app(a.app))
                    HStack(spacing: 4) {
                        if a.connected { Circle().fill(a.live ? .green : .yellow).frame(width: 6, height: 6) }
                        Text(detail(a))
                    }
                    .font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if working.contains(a.app) {
                    ProgressView().controlSize(.small)
                } else if a.connected {
                    Button(t("断开…", "Disconnect…")) { confirmDisconnect = a }
                } else if a.installed {
                    Button(t("接入", "Connect")) { Task { await connect(a.app) } }
                }
            }
            if a.connected && !a.todo.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(a.todo, id: \.self) { code in
                        Text(todoText(code, app: a.app)).font(.caption).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if a.app == "codex", let id = a.agent {
                        Button(t("让 Codex 调用 agentama 时不再问我", "Let Codex call agentama without asking")) { Task { await allowTools(id) } }
                            .buttonStyle(.link).font(.caption)
                    }
                }
                .padding(.leading, 42)
            }
        }
        .padding(.vertical, 2)
    }

    private func otherRow(_ a: AgentInfo) -> some View {
        HStack(spacing: 10) {
            AppIcon(app: a.app)
            VStack(alignment: .leading, spacing: 1) {
                Text(a.id)
                Text("\(Labels.app(a.app)) · \(Labels.status(a.status))").font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            Button(t("设置…", "Settings…")) { editing = a.id }
        }
    }

    private func detail(_ a: AppSetup) -> String {
        if !a.installed { return t("没检测到", "Not found") }
        if a.connected {
            return a.live ? t("已接入", "Connected") : t("已接入，等它第一次调用 agentama", "Connected, waiting for its first agentama call")
        }
        if a.agent != nil { return t("没接完，再点一次接入", "Not finished; click Connect again") }
        return a.running == true ? t("运行中", "Running") : t("已安装", "Installed")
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

/// The app's own icon, found by its bundle id; a symbol when it is not installed.
struct AppIcon: View {
    let app: String

    private static let bundles = [
        "claude-code": ["com.anthropic.claudefordesktop"],
        "codex": ["com.openai.codex", "com.openai.chat"],
        "antigravity": ["com.google.antigravity"],
    ]

    var body: some View {
        if let url = (Self.bundles[app] ?? []).lazy.compactMap({ NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }).first {
            Image(nsImage: NSWorkspace.shared.icon(forFile: url.path)).resizable().frame(width: 32, height: 32)
        } else {
            Image(systemName: "app.dashed").font(.system(size: 24)).foregroundStyle(.secondary).frame(width: 32, height: 32)
        }
    }
}
