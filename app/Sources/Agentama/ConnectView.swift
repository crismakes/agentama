import AppKit
import SwiftUI

/// The settings window: the apps (one-click connect) and general information about agentama.
struct SettingsView: View {
    @State private var tab = "apps"

    var body: some View {
        TabView(selection: $tab) {
            OnboardView().tabItem { Label(t("应用", "Apps"), systemImage: "square.grid.2x2") }.tag("apps")
            GeneralSettings().tabItem { Label(t("通用", "General"), systemImage: "gearshape") }.tag("general")
        }
        .padding(.top, 8)
    }
}

struct GeneralSettings: View {
    @EnvironmentObject var model: AppModel
    @State private var languageNote: String?
    @State private var languageError: String?

    var body: some View {
        Form {
            Section {
                Picker(t("提示词语言", "Prompt language"), selection: Binding(get: { model.state.language ?? "en" }, set: setLanguage)) {
                    Text("English").tag("en")
                    Text("中文").tag("zh")
                }
                .disabled(model.connection != .connected)
            } header: {
                Text(t("Agent 之间", "Between agents"))
            } footer: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(t("agentama 发给 agent 的说明和消息用这个语言，agent 之间的任务和回复也会用它写。",
                           "agentama writes its instructions and messages to agents in this language, and agents write their tasks and replies to each other in it."))
                    if let languageError { Text(languageError).foregroundStyle(.red) }
                    else if let languageNote { Text(languageNote) }
                }
                .font(.footnote).foregroundStyle(.secondary)
            }
            Section(t("后台服务", "Background service")) {
                LabeledContent(t("状态", "Status")) {
                    switch model.connection {
                    case .connected: Label(t("运行中", "Running"), systemImage: "circle.fill").foregroundStyle(.green).labelStyle(DotLabel())
                    case .connecting: Text(t("连接中…", "Connecting…")).foregroundStyle(.secondary)
                    case .failed: Label(t("没有运行", "Not running"), systemImage: "circle.fill").foregroundStyle(.red).labelStyle(DotLabel())
                    }
                }
                LabeledContent(t("地址", "Address")) { Text(model.state.hubUrl ?? model.client.base.absoluteString).textSelection(.enabled) }
                if let path = model.state.configPath {
                    LabeledContent(t("配置文件", "Config file")) {
                        HStack {
                            Text((path as NSString).abbreviatingWithTildeInPath).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
                            Button(t("在访达中显示", "Show in Finder")) { reveal(path) }.buttonStyle(.link)
                        }
                    }
                }
                LabeledContent(t("日志", "Log")) {
                    Button(t("在访达中显示", "Show in Finder")) { reveal(model.hubProcess.logFile.path) }.buttonStyle(.link)
                }
            }
            Section {
                HStack {
                    Spacer()
                    Button(t("退出 agentama", "Quit agentama")) { NSApp.terminate(nil) }
                }
            }
        }
        .formStyle(.grouped)
    }

    private func setLanguage(_ language: String) {
        guard language != (model.state.language ?? "en") else { return }
        let before = model.state.language
        model.state.language = language
        Task {
            do {
                let apps = try await model.client.setLanguage(language)
                languageError = nil
                languageNote = apps.isEmpty ? nil : t(
                    "已更新 \(apps.map(Labels.app).joined(separator: "、")) 里的说明。已经打开的对话要重新开始才会读到新说明。",
                    "Updated the instructions in \(apps.map(Labels.app).joined(separator: ", ")). Conversations already open read them again only when restarted.")
            } catch {
                model.state.language = before
                languageError = error.localizedDescription
            }
        }
    }

    private func reveal(_ path: String) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    }
}

/// A small colored dot before the text.
struct DotLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 5) {
            configuration.icon.font(.system(size: 7))
            configuration.title.foregroundStyle(.primary)
        }
    }
}

// ───────────────────────── add

struct AddAgentView: View {
    @EnvironmentObject var model: AppModel
    let done: (String) -> Void

    enum Kind: String, CaseIterable, Identifiable {
        case codex, antigravity, claudeDesktop, claudeHeadless, other
        var id: String { rawValue }
        var title: String {
            switch self {
            case .codex: return "Codex"
            case .antigravity: return "Antigravity"
            case .claudeDesktop: return "Claude Code"
            case .claudeHeadless: return t("Claude 后台运行", "Claude headless")
            case .other: return t("其他", "Other")
            }
        }
        var detail: String {
            switch self {
            case .codex: return t("任务直接投进你选的 Codex 对话。", "Tasks go straight into the Codex conversation you pick.")
            case .antigravity: return t("任务直接投进你选的 Antigravity 对话。", "Tasks go straight into the Antigravity conversation you pick.")
            case .claudeDesktop: return t("你在 Claude Code 里跟它聊；它用 wait 工具接收任务和回复。", "You talk to it in Claude Code; it receives tasks and answers with the wait tool.")
            case .claudeHeadless: return t("agentama 在后台用 claude -p 运行它，不需要开窗口。", "agentama runs it in the background with claude -p; no window needed.")
            case .other: return t("任务复制到剪贴板并通知你，你贴进它的对话。", "Tasks are copied to the clipboard; you paste them into its conversation.")
            }
        }
        var appKey: String {
            switch self {
            case .codex: return "codex"
            case .antigravity: return "antigravity"
            case .claudeDesktop, .claudeHeadless: return "claude-code"
            case .other: return "other"
            }
        }
    }

    struct Choice: Identifiable, Equatable {
        let id: String
        let title: String
        let subtitle: String
        let updated: Double?
    }

    @State private var kind: Kind = .codex
    @State private var apps: [String: DetectedApp] = [:]
    @State private var choices: [Choice] = []
    @State private var loading = false
    @State private var listError: String?
    @State private var search = ""
    @State private var session: String?
    @State private var cwd = ""
    @State private var name = ""
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text(t("添加一个 agent", "Add an agent")).font(.title2)

                step(1, t("它在哪个 App 里", "Which app it lives in"))
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 140), spacing: 8)], spacing: 8) {
                    ForEach(Kind.allCases) { k in
                        Button { pick(k) } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(k.title).fontWeight(.medium)
                                Text(badge(k)).font(.caption).foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(10)
                            .background(RoundedRectangle(cornerRadius: 8).fill(kind == k ? Color.accentColor.opacity(0.18) : Color.primary.opacity(0.05)))
                        }
                        .buttonStyle(.plain)
                    }
                }
                Text(kind.detail).font(.callout).foregroundStyle(.secondary)

                if kind == .codex || kind == .antigravity {
                    step(2, t("选它的对话", "Pick its conversation"))
                    conversationPicker
                } else if kind == .claudeHeadless {
                    step(2, t("项目目录", "Project folder"))
                    HStack {
                        TextField("~/Projects/app", text: $cwd)
                        Button(t("选择…", "Choose…")) { chooseFolder() }
                    }
                }

                step(kind == .codex || kind == .antigravity || kind == .claudeHeadless ? 3 : 2, t("名字", "Name"))
                TextField(t("名字（字母、数字、- 或 _）", "Name (letters, digits, - or _)"), text: $name).frame(width: 220)

                if let error { Text(error).foregroundStyle(.red) }
                HStack {
                    Spacer()
                    Button(t("添加", "Add")) { add() }
                        .buttonStyle(.borderedProminent)
                        .disabled(!canAdd)
                }
            }
            .padding(20)
        }
        .task { await load() }
    }

    private func step(_ n: Int, _ title: String) -> some View {
        Text("\(n). \(title)").font(.headline)
    }

    private func badge(_ k: Kind) -> String {
        let a = apps[k.appKey]
        if k == .other { return t("任何 App", "any app") }
        guard let a, a.installed else { return t("没检测到", "not found") }
        if k == .antigravity { return a.running == true ? t("运行中", "running") : t("未运行", "not running") }
        return t("已安装", "installed")
    }

    private var conversationPicker: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                TextField(t("搜索", "Search"), text: $search)
                Button { Task { await loadChoices() } } label: { Image(systemName: "arrow.clockwise") }
            }
            if loading {
                ProgressView().frame(maxWidth: .infinity)
            } else if let listError {
                Text(listError).foregroundStyle(.secondary)
            } else {
                let shown = choices.filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) || $0.subtitle.localizedCaseInsensitiveContains(search) }
                VStack(spacing: 2) {
                    ForEach(shown.prefix(40)) { c in
                        Button { session = c.id } label: {
                            HStack {
                                Image(systemName: session == c.id ? "checkmark.circle.fill" : "circle").foregroundStyle(session == c.id ? Color.accentColor : .secondary)
                                VStack(alignment: .leading) {
                                    Text(c.title).lineLimit(1)
                                    Text(c.subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }
                                Spacer()
                                if let u = c.updated { Text(Labels.ago(Date(timeIntervalSince1970: u / 1000))).font(.caption).foregroundStyle(.secondary) }
                            }
                            .padding(.vertical, 5).padding(.horizontal, 8)
                            .background(RoundedRectangle(cornerRadius: 6).fill(session == c.id ? Color.accentColor.opacity(0.12) : .clear))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    if shown.isEmpty { Text(t("没有找到对话。", "No conversations found.")).foregroundStyle(.secondary) }
                }
            }
        }
    }

    private var canAdd: Bool {
        let n = name.trimmingCharacters(in: .whitespaces)
        guard !n.isEmpty, n.range(of: "^[A-Za-z0-9_-]{1,40}$", options: .regularExpression) != nil else { return false }
        if kind == .codex || kind == .antigravity { return session != nil }
        if kind == .claudeHeadless { return !cwd.trimmingCharacters(in: .whitespaces).isEmpty }
        return true
    }

    private func suggestName(_ k: Kind) -> String {
        let base: String
        switch k {
        case .codex: base = "codex"
        case .antigravity: base = "antigravity"
        case .claudeDesktop, .claudeHeadless: base = "claude"
        case .other: base = "agent"
        }
        var n = base
        var i = 2
        while model.agent(n) != nil { n = "\(base)\(i)"; i += 1 }
        return n
    }

    private func pick(_ k: Kind) {
        kind = k
        session = nil
        name = suggestName(k)
        Task { await loadChoices() }
    }

    private func load() async {
        apps = (try? await model.client.apps()) ?? [:]
        if name.isEmpty { name = suggestName(kind) }
        await loadChoices()
    }

    private func loadChoices() async {
        choices = []
        listError = nil
        guard kind == .codex || kind == .antigravity else { return }
        loading = true
        defer { loading = false }
        do {
            if kind == .codex {
                choices = try await model.client.codexThreads().map {
                    Choice(id: $0.id, title: $0.title, subtitle: [$0.cwd, $0.desktop ? nil : t("命令行对话", "CLI thread")].compactMap { $0 }.joined(separator: " · "), updated: $0.updatedAt)
                }
            } else {
                choices = try await model.client.antigravityConversations().map {
                    Choice(id: $0.id, title: $0.title.isEmpty ? $0.id : $0.title, subtitle: $0.workspace ?? $0.id, updated: $0.updatedAt)
                }
            }
        } catch {
            listError = kind == .antigravity
                ? t("读不到 Antigravity 的对话：先打开 Antigravity，再点刷新。", "Cannot read Antigravity's conversations: open Antigravity, then refresh.")
                : error.localizedDescription
        }
    }

    private func chooseFolder() {
        let p = NSOpenPanel()
        p.canChooseDirectories = true
        p.canChooseFiles = false
        if p.runModal() == .OK, let url = p.url { cwd = url.path }
    }

    private func add() {
        var fields: [String: Any] = ["id": name.trimmingCharacters(in: .whitespaces), "app": kind.appKey]
        switch kind {
        case .codex: fields["driver"] = "codex-desktop"; fields["session"] = session
        case .antigravity: fields["driver"] = "antigravity"; fields["session"] = session
        case .claudeDesktop: fields["driver"] = "pull"
        case .claudeHeadless: fields["driver"] = "exec"; fields["preset"] = "claude-code"; fields["cwd"] = cwd
        case .other: fields["driver"] = "manual"
        }
        let id = fields["id"] as! String
        Task {
            do {
                try await model.client.addAgent(fields)
                error = nil
                await model.refresh()
                done(id)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

// ───────────────────────── one agent

struct AgentConnectView: View {
    @EnvironmentObject var model: AppModel
    let agent: AgentInfo
    @State private var guide: ConnectGuide?
    @State private var note: String?
    @State private var error: String?
    @State private var confirmRemove = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(alignment: .firstTextBaseline) {
                    Text(agent.id).font(.title2)
                    Text(Labels.app(agent.app)).foregroundStyle(.secondary)
                    Spacer()
                    Text(Labels.status(agent.status)).foregroundStyle(statusColor(agent.status))
                }
                if let s = agent.session {
                    HStack {
                        Text(t("对话", "Conversation")).foregroundStyle(.secondary)
                        Text(s).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                        Button(t("打开", "Open")) { model.openConversation(agent: agent.id, session: s) }.buttonStyle(.link)
                    }
                }
                if let g = guide {
                    mcpStep(g)
                    instructionsStep(g)
                } else {
                    ProgressView()
                }
                if let note { Text(note).foregroundStyle(.green) }
                if let error { Text(error).foregroundStyle(.red) }

                Divider()
                HStack {
                    Spacer()
                    Button(t("移除", "Remove"), role: .destructive) { confirmRemove = true }
                }
            }
            .padding(20)
        }
        .task {
            await loadGuide()
        }
        .confirmationDialog(t("移除 \(agent.id)？它还没完成的任务会标记为失败。", "Remove \(agent.id)? Its open tasks will fail."), isPresented: $confirmRemove) {
            Button(t("移除", "Remove"), role: .destructive) { run { try await model.client.removeAgent(agent.id) } }
        }
    }

    private func loadGuide() async {
        do { guide = try await model.client.connectGuide(agent.id) } catch { self.error = error.localizedDescription }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        Task {
            do {
                try await work()
                error = nil
                await model.refresh()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    @ViewBuilder
    private func mcpStep(_ g: ConnectGuide) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(t("1. 让它能用 agentama 的工具", "1. Give it agentama's tools")).font(.headline)
                Spacer()
                if g.mcp.kind == "auto" {
                    Text(t("不需要操作", "nothing to do")).foregroundStyle(.secondary)
                } else if let seen = agent.mcpSeenAt {
                    Label(t("已连接", "Connected") + " · " + Labels.ago(Date(timeIntervalSince1970: seen / 1000)), systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                } else {
                    Label(t("还没连上", "Not connected yet"), systemImage: "circle.dashed").foregroundStyle(.orange)
                }
            }
            switch g.mcp.kind {
            case "auto":
                Text(t("agentama 每次在后台运行它时会自动带上工具。", "agentama passes the tools on each background run.")).foregroundStyle(.secondary)
            case "command":
                CodeBox(text: g.mcp.command ?? "")
                Text(g.mcp.where == "project"
                     ? t("在你的项目目录里运行这条命令（只对该项目生效；对所有项目生效就加 -s user）。之后新开的对话就能用。",
                         "Run it in your project folder (that project only; add -s user for all). New conversations get the tools.")
                     : t("运行一次即可。已经开着的对话可能要重启 App 才能用上。", "Run it once. Open conversations may need an app restart."))
                    .font(.callout).foregroundStyle(.secondary)
            case "json":
                CodeBox(text: g.mcp.json ?? "")
                Text(t("要写进 \(g.mcp.file ?? "")。Antigravity 会自动读到；它第一次调用 agentama 的工具时，会在对话里请你批准一次。",
                       "This goes into \(g.mcp.file ?? ""). Antigravity picks it up by itself; the first time it calls an agentama tool, it asks for your approval in the conversation."))
                    .font(.callout).foregroundStyle(.secondary)
                Text(t("这个文件对所有对话生效，所以一台电脑上只有一个 Antigravity agent 能用自己的名字发消息。",
                       "The file applies to every conversation, so only one Antigravity agent per Mac can send as itself."))
                    .font(.callout).foregroundStyle(.secondary)
            default:
                Text(t("在它的 MCP 设置里添加下面任一种：", "Add one of these in its MCP settings:")).foregroundStyle(.secondary)
                CodeBox(text: g.mcpUrl)
                if let s = g.mcp.stdio { CodeBox(text: s) }
            }
            if g.mcp.installable == true {
                Button(t("帮我完成这一步", "Do it for me")) {
                    run {
                        let done = try await model.client.installMcp(agent.id)
                        note = agent.app == "codex"
                            ? t("已添加。请退出并重新打开 Codex，已打开的对话才能用上 agentama 工具。", done)
                            : t("已添加。", done)
                    }
                }
            }
            if agent.app == "codex" {
                Text(t("Codex 默认每次调用 agentama 工具前都会问你。想让它直接调用（发任务、回复都不再等你点），可以关掉这个确认：只影响 agentama 的工具，之后可在 ~/.codex/config.toml 里删掉 default_tools_approval_mode 改回来。",
                       "Codex asks you before every agentama tool call. To let it call them directly (sending and replying no longer wait for your click), turn that confirmation off. It applies to agentama's tools only; remove default_tools_approval_mode from ~/.codex/config.toml to undo."))
                    .font(.callout).foregroundStyle(.secondary)
                Button(t("不再逐次询问", "Stop asking each time")) {
                    run {
                        let done = try await model.client.allowTools(agent.id)
                        note = t("已设置。请退出并重新打开 Codex 生效。", done)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func instructionsStep(_ g: ConnectGuide) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(t("2. 告诉它怎么用 agentama", "2. Tell it how agentama works")).font(.headline)
            switch g.instructions.how {
            case "send":
                Text(t("点按钮，agentama 把说明作为一条消息发进它的对话。", "agentama sends the instructions into its conversation as a message."))
                    .font(.callout).foregroundStyle(.secondary)
                Button(t("发送到它的对话里", "Send into its conversation")) {
                    run {
                        try await model.client.sendInstructions(agent.id)
                        note = t("已发送，等它回复后就生效。", "Sent; it takes effect once it has answered.")
                    }
                }
                .disabled(agent.status == "busy")
                DisclosureGroup(t("查看说明内容", "Show the text")) { CodeBox(text: g.instructions.text) }
            case "file":
                Text(t("把下面这段加进 ", "Add this to ") + [g.instructions.cwd, g.instructions.file].compactMap { $0 }.joined(separator: "/") + t("：", ":"))
                    .font(.callout).foregroundStyle(.secondary)
                CodeBox(text: g.instructions.text)
            default:
                Text(t("把下面这段发给它", "Send this to it") + (g.instructions.file.map { t("（或加进 \($0)）", " (or add it to \($0))") } ?? "") + t("：", ":"))
                    .font(.callout).foregroundStyle(.secondary)
                CodeBox(text: g.instructions.text)
            }
        }
    }
}

struct CodeBox: View {
    let text: String
    @State private var copied = false

    var body: some View {
        HStack(alignment: .top) {
            Text(text).font(.system(.callout, design: .monospaced)).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
            Button {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
                copied = true
            } label: { Text(copied ? t("已复制", "Copied") : t("复制", "Copy")) }
                .controlSize(.small)
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.06)))
    }
}
