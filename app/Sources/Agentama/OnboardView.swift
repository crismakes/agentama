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
        VStack(alignment: .leading, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text(t("点「接入」，agentama 会装好工具、写好用法说明，这个应用的所有对话都能用。",
                           "Click Connect: agentama installs its tools and instructions for every conversation of that app."))
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.bottom, 4)

                    if loading && apps.isEmpty {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                    ForEach(apps) { a in row(a) }

                    if !others.isEmpty {
                        Text(t("手动添加的", "Added by hand")).font(.subheadline).foregroundStyle(.secondary).padding(.top, 8)
                        ForEach(others) { a in otherRow(a) }
                    }

                    if let note { Text(note).foregroundStyle(.green).fixedSize(horizontal: false, vertical: true) }
                    if let error {
                        Text(error).foregroundStyle(.red).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(20)
            }
            Divider()
            HStack {
                Button(t("手动添加…", "Add by hand…")) { adding = true }.buttonStyle(.link)
                Spacer()
                Button { Task { await load() } } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.borderless).help(t("刷新", "Refresh"))
                if apps.contains(where: { $0.installed && !$0.connected }) {
                    Button(t("全部接入", "Connect all")) { Task { await connectAll() } }
                        .buttonStyle(.borderedProminent)
                        .disabled(!working.isEmpty)
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 12)
        }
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
                HStack { Spacer(); Button(t("关闭", "Close")) { adding = false } }.padding(12)
            }
            .environmentObject(model)
            .frame(width: 620, height: 560)
        }
        .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            VStack(spacing: 0) {
                if let id = editing, let a = model.agent(id) {
                    AgentConnectView(agent: a)
                } else {
                    Text(t("这个 agent 已移除。", "This agent was removed.")).foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                Divider()
                HStack { Spacer(); Button(t("关闭", "Close")) { editing = nil } }.padding(12)
            }
            .environmentObject(model)
            .frame(width: 620, height: 560)
        }
    }

    @ViewBuilder
    private func row(_ a: AppSetup) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: a.connected ? "checkmark.circle.fill" : a.installed ? "circle" : "minus.circle")
                    .foregroundStyle(a.connected ? .green : .secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(Labels.app(a.app)).fontWeight(.semibold)
                    Text(detail(a)).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if working.contains(a.app) {
                    ProgressView().controlSize(.small)
                } else if a.connected {
                    Button(t("断开", "Disconnect")) { confirmDisconnect = a }.buttonStyle(.borderless).foregroundStyle(.secondary)
                } else if a.installed {
                    Button(t("接入", "Connect")) { Task { await connect(a.app) } }.buttonStyle(.borderedProminent)
                }
            }
            if a.connected && !a.todo.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(a.todo, id: \.self) { code in
                        Text("· " + todoText(code, app: a.app)).font(.caption).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if a.app == "codex", let id = a.agent {
                        Button(t("让 Codex 调用 agentama 时不再问我", "Let Codex call agentama without asking")) { Task { await allowTools(id) } }
                            .buttonStyle(.link).font(.caption)
                    }
                }
                .padding(.leading, 26)
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.05)))
    }

    private func otherRow(_ a: AgentInfo) -> some View {
        HStack(spacing: 10) {
            Circle().fill(statusColor(a.status)).frame(width: 8, height: 8)
            Text(a.id).fontWeight(.medium)
            Text(Labels.app(a.app)).font(.caption).foregroundStyle(.secondary)
            Spacer()
            Button(t("设置", "Settings")) { editing = a.id }.buttonStyle(.borderless)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.05)))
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
