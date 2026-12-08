import SwiftUI

/// One-click setup: the apps agentama found on this Mac, each with a Connect button that adds the agent, gives the
/// app agentama's tools and writes agentama's instructions where all its conversations read them.
struct OnboardView: View {
    @EnvironmentObject var model: AppModel
    @State private var apps: [AppSetup] = []
    @State private var loading = true
    @State private var working: Set<String> = []
    @State private var error: String?
    @State private var confirmDisconnect: AppSetup?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text(t("一键接入", "Connect your apps")).font(.title2).bold()
                Text(t("agentama 在这台 Mac 上找到了下面这些应用。点「接入」：它会登记这个 agent、装好 agentama 的工具、把用法说明写到这个应用所有对话都会读的地方。不用复制命令。",
                       "agentama found these apps on this Mac. Click Connect: it adds the agent, installs agentama's tools and puts the instructions where every conversation of that app reads them. No commands to copy."))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                if loading && apps.isEmpty {
                    ProgressView().frame(maxWidth: .infinity)
                }
                ForEach(apps) { a in row(a) }

                HStack {
                    Button(t("刷新", "Refresh")) { Task { await load() } }
                    Spacer()
                    Button(t("全部接入", "Connect all")) { Task { await connectAll() } }
                        .buttonStyle(.borderedProminent)
                        .disabled(!working.isEmpty || !apps.contains { $0.installed && !$0.connected })
                }
                if let error {
                    Text(error).foregroundStyle(.red).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(20)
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
    }

    @ViewBuilder
    private func row(_ a: AppSetup) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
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
                    Button(t("断开", "Disconnect")) { confirmDisconnect = a }
                } else if a.installed {
                    Button(a.agent == nil ? t("接入", "Connect") : t("修复", "Repair")) { Task { await connect(a.app) } }
                        .buttonStyle(.borderedProminent)
                }
            }
            if a.connected {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(a.todo, id: \.self) { code in
                        Label(todoText(code, app: a.app), systemImage: "hand.point.right").font(.callout)
                    }
                }
                .padding(.leading, 26)
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.secondary.opacity(0.08)))
    }

    private func detail(_ a: AppSetup) -> String {
        if !a.installed { return t("没检测到", "Not found") }
        if a.connected {
            let who = t("名字：\(a.agent ?? "")", "as \(a.agent ?? "")")
            return a.live ? "\(who) · " + t("已连上", "connected") : "\(who) · " + t("等它第一次调用 agentama", "waiting for its first agentama call")
        }
        if a.agent != nil {
            var missing: [String] = []
            if !a.mcp { missing.append(t("工具", "tools")) }
            if !a.instructions { missing.append(t("说明", "instructions")) }
            return t("已登记，还缺：", "Added, missing: ") + missing.joined(separator: t("、", ", "))
        }
        if a.running == true { return t("运行中", "Running") }
        return t("已安装", "Installed")
    }

    private func todoText(_ code: String, app: String) -> String {
        switch (code, app) {
        case ("new-session", _):
            return t("新开的 Claude Code 会话才会用上（已经开着的会话不会）。", "New Claude Code sessions get it (sessions already open do not).")
        case ("restart-app", "codex"):
            return t("退出并重新打开 Codex，已经开着的对话才能用上工具。", "Quit and reopen Codex so open conversations get the tools.")
        case ("approve-first-call", "codex"):
            return t("Codex 调用 agentama 前会请你点允许；在接入窗口的 Codex 页可以关掉这个确认。", "Codex asks before each agentama call; you can turn that off on Codex's page in this window.")
        case ("approve-first-call", _):
            return t("每个对话第一次调用 agentama 时，在对话里点一次允许。", "Each conversation asks once, at its first agentama call: allow it there.")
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
}
