import AppKit
import MetalUI
import SwiftUI

/// The settings window: the apps (one-click connect) and general information about agentama.
struct SettingsView: View {
    /// `--tab general` opens on General (for screenshots).
    @State private var tab: String = {
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--tab"), i + 1 < args.count { return args[i + 1] }
        return "apps"
    }()

    var body: some View {
        ZStack {
            PageBackground()
            VStack(spacing: 0) {
                HStack {
                    Spacer()
                    MetalLabel(t("设置", "Settings"), style: .engraved)
                    Spacer()
                }
                .frame(height: titleStrip)
                MetalTabs(t("设置", "Settings"), selection: $tab, options: [
                    MetalTab("apps", title: t("应用", "Apps")),
                    MetalTab("general", title: t("通用", "General")),
                ]) { tab in
                    ScrollView {
                        Group {
                            if tab == "apps" { OnboardView() } else { GeneralSettings() }
                        }
                        .padding(.horizontal, MetalSpace.s24)
                        .padding(.vertical, MetalSpace.s20)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .padding(.horizontal, MetalSpace.s24)
                .padding(.top, MetalSpace.s4)
            }
            .ignoresSafeArea(.container, edges: .top) // the strip is the title bar
        }
        .frame(minWidth: 540, minHeight: 460)
    }
}

struct GeneralSettings: View {
    @EnvironmentObject var model: AppModel
    @State private var languageNote: String?
    @State private var languageError: String?

    var body: some View {
        VStack(alignment: .leading, spacing: MetalSpace.s8) {
            MetalSettings {
                MetalSettings.Section(t("Agent 之间", "Between agents")) {
                    MetalSettings.Row(t("提示词语言", "Prompt language"),
                                      detail: t("agentama 写给 agent 的说明和消息用这个语言，agent 之间的任务和回复也用它写。",
                                                "agentama writes to agents in this language, and agents write tasks and replies in it.")) {
                        MetalSwitcher(t("提示词语言", "Prompt language"),
                                      selection: Binding(get: { model.state.language ?? "en" }, set: setLanguage),
                                      options: [(value: "en", title: "English"), (value: "zh", title: "中文")], size: .compact)
                            .disabled(model.connection != .connected)
                    }
                }
                MetalSettings.Section(t("后台服务", "Background service")) {
                    MetalSettings.Row(t("后台服务", "Background service"), detail: model.state.hubUrl ?? model.client.base.absoluteString) {
                        serviceBadge
                    }
                    if let path = model.state.configPath {
                        MetalSettings.Row(t("配置文件", "Config file"), detail: (path as NSString).abbreviatingWithTildeInPath) {
                            MetalButton(t("显示", "Show"), icon: .external, size: .compact) { reveal(path) }
                        }
                    }
                    MetalSettings.Row(t("日志", "Log"), detail: (model.hubProcess.logFile.path as NSString).abbreviatingWithTildeInPath) {
                        MetalButton(t("显示", "Show"), icon: .external, size: .compact) { reveal(model.hubProcess.logFile.path) }
                    }
                    MetalSettings.Row(t("退出 agentama", "Quit agentama"),
                                      detail: t("菜单栏图标和它启动的后台服务一起停止。", "Stops the menu bar app and the service it started.")) {
                        MetalButton(t("退出", "Quit"), icon: .close, size: .compact) { NSApp.terminate(nil) }
                    }
                }
            }
            if let languageError { Text(languageError).metalType(MetalType.meta).foregroundStyle(Tint.red) }
            else if let languageNote { Text(languageNote).metalType(MetalType.meta).ink(.secondary) }
        }
    }

    @ViewBuilder private var serviceBadge: some View {
        switch model.connection {
        case .connected: MetalStatusBadge(t("运行中", "Running"), led: .live, tone: .quiet)
        case .connecting: MetalStatusBadge(t("连接中", "Connecting"), led: .waiting, tone: .quiet, gesture: .breathe)
        case .failed: MetalStatusBadge(t("没有运行", "Not running"), led: .failed, tone: .quiet)
        }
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

/// A sheet's frame: MetalUI's page, its content, and a Close key at the bottom.
struct SheetFrame<Content: View>: View {
    let close: () -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        ZStack {
            PageBackground()
            VStack(spacing: 0) {
                content()
                MetalRule(.horizontal).padding(.horizontal, MetalSpace.s12)
                HStack {
                    Spacer()
                    MetalButton(t("关闭", "Close"), action: close).keyboardShortcut(.cancelAction)
                }
                .padding(MetalSpace.s12)
            }
        }
        .frame(width: 600, height: 560)
    }
}

/// A numbered step's heading.
struct StepTitle: View {
    let n: Int
    let title: String
    init(_ n: Int, _ title: String) { self.n = n; self.title = title }

    var body: some View {
        HStack(spacing: MetalSpace.s8) {
            MetalKbd("\(n)", size: .small)
            Text(title).metalType(MetalType.title).ink(.primary)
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
            VStack(alignment: .leading, spacing: MetalSpace.s16) {
                Text(t("添加一个 agent", "Add an agent")).metalType(MetalType.display).ink(.primary)

                StepTitle(1, t("它在哪个 App 里", "Which app it lives in"))
                VStack(spacing: MetalSpace.s2) {
                    ForEach(Kind.allCases) { k in
                        Button { pick(k) } label: {
                            MetalRow(.list, selected: kind == k) {
                                AppIcon(app: k.appKey, size: 20)
                            } text: {
                                Text(k.title).metalType(MetalType.ui).ink(.primary)
                            } trail: {
                                Text(badge(k)).metalType(MetalType.meta).ink(.tertiary)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
                Text(kind.detail).metalType(MetalType.body).ink(.secondary)

                if kind == .codex || kind == .antigravity {
                    StepTitle(2, t("选它的对话", "Pick its conversation"))
                    conversationPicker
                } else if kind == .claudeHeadless {
                    StepTitle(2, t("项目目录", "Project folder"))
                    HStack {
                        MetalTextField(placeholder: "~/Projects/app", text: $cwd, mono: true)
                        MetalButton(t("选择…", "Choose…"), size: .compact) { chooseFolder() }
                    }
                }

                StepTitle(kind == .codex || kind == .antigravity || kind == .claudeHeadless ? 3 : 2, t("名字", "Name"))
                MetalTextField(placeholder: t("名字（字母、数字、- 或 _）", "Name (letters, digits, - or _)"), text: $name).frame(width: 240)

                if let error { Text(error).metalType(MetalType.body).foregroundStyle(Tint.red) }
                HStack {
                    Spacer()
                    MetalButton(t("添加", "Add"), icon: .plus, cap: .primary) { add() }
                        .disabled(!canAdd)
                }
            }
            .padding(MetalSpace.s24)
        }
        .task { await load() }
    }

    private func badge(_ k: Kind) -> String {
        let a = apps[k.appKey]
        if k == .other { return t("任何 App", "any app") }
        guard let a, a.installed else { return t("没检测到", "not found") }
        if k == .antigravity { return a.running == true ? t("运行中", "running") : t("未运行", "not running") }
        return t("已安装", "installed")
    }

    private var conversationPicker: some View {
        VStack(alignment: .leading, spacing: MetalSpace.s8) {
            HStack {
                MetalTextField(placeholder: t("搜索", "Search"), text: $search)
                MetalIconButton(t("刷新", "Refresh"), icon: .retry) { Task { await loadChoices() } }
                    .help(t("刷新", "Refresh"))
            }
            if loading {
                Waiting(text: t("正在读取对话…", "Reading conversations…")).frame(maxWidth: .infinity)
            } else if let listError {
                Text(listError).metalType(MetalType.body).ink(.secondary)
            } else {
                let shown = choices.filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) || $0.subtitle.localizedCaseInsensitiveContains(search) }
                VStack(spacing: MetalSpace.s2) {
                    ForEach(shown.prefix(40)) { c in
                        Button { session = c.id } label: { ChoiceRow(choice: c, selected: session == c.id) }
                            .buttonStyle(.plain)
                    }
                    if shown.isEmpty { Text(t("没有找到对话。", "No conversations found.")).metalType(MetalType.body).ink(.secondary) }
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

/// One conversation to pick.
private struct ChoiceRow: View {
    let choice: AddAgentView.Choice
    let selected: Bool

    var body: some View {
        MetalRow(.list, selected: selected) {
            MetalIcon(selected ? .check : .note, size: 16).ink(selected ? .primary : .tertiary)
        } text: {
            VStack(alignment: .leading, spacing: 1) {
                Text(choice.title).metalType(MetalType.ui).ink(.primary).lineLimit(1)
                Text(choice.subtitle).metalType(MetalType.meta).ink(.tertiary).lineLimit(1)
            }
        } trail: {
            if let u = choice.updated {
                Text(Labels.ago(Date(timeIntervalSince1970: u / 1000))).metalType(MetalType.meta).ink(.tertiary)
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
    @State private var showText = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: MetalSpace.s20) {
                HStack(alignment: .center, spacing: MetalSpace.s8) {
                    Text(agent.id).metalType(MetalType.display).ink(.primary)
                    Text(Labels.app(agent.app)).metalType(MetalType.ui).ink(.secondary)
                    Spacer()
                    MetalStatusBadge(Labels.status(agent.status), led: AgentLamp(agent).kind, tone: .quiet, gesture: AgentLamp(agent).gesture)
                }
                if let s = agent.session {
                    HStack(spacing: MetalSpace.s8) {
                        MetalLabel(t("对话", "Conversation"), style: .engraved)
                        Text(s).metalType(MetalType.readout).ink(.secondary).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
                        MetalButton(t("打开", "Open"), icon: .external, size: .compact) { model.openConversation(agent: agent.id, session: s) }
                    }
                }
                if let g = guide {
                    mcpStep(g)
                    instructionsStep(g)
                } else {
                    Waiting(text: t("正在读取…", "Loading…"))
                }
                if let note { Text(note).metalType(MetalType.body).foregroundStyle(Tint.green) }
                if let error { Text(error).metalType(MetalType.body).foregroundStyle(Tint.red).textSelection(.enabled) }

                MetalRule(.horizontal)
                HStack {
                    Spacer()
                    MetalButton(t("移除", "Remove"), icon: .trash, cap: .destructive, size: .compact) { confirmRemove = true }
                }
            }
            .padding(MetalSpace.s24)
        }
        .task { await loadGuide() }
        .metalAlertDialog(t("移除 \(agent.id)？", "Remove \(agent.id)?"),
                          message: t("它还没完成的任务会标记为失败。", "Its open tasks will fail."),
                          isPresented: $confirmRemove, confirm: t("移除", "Remove"), cancel: t("取消", "Cancel")) {
            run { try await model.client.removeAgent(agent.id) }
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

    private func hint(_ s: String) -> some View {
        Text(s).metalType(MetalType.body).ink(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func mcpStep(_ g: ConnectGuide) -> some View {
        VStack(alignment: .leading, spacing: MetalSpace.s8) {
            HStack {
                StepTitle(1, t("让它能用 agentama 的工具", "Give it agentama's tools"))
                Spacer()
                if g.mcp.kind == "auto" {
                    MetalStatusBadge(t("不需要操作", "Nothing to do"), led: .off, tone: .quiet)
                } else if let seen = agent.mcpSeenAt {
                    MetalStatusBadge(t("已连接", "Connected") + " · " + Labels.ago(Date(timeIntervalSince1970: seen / 1000)), led: .live, tone: .quiet)
                } else {
                    MetalStatusBadge(t("还没连上", "Not connected yet"), led: .waiting, tone: .quiet, gesture: .breathe)
                }
            }
            switch g.mcp.kind {
            case "auto":
                hint(t("agentama 每次在后台运行它时会自动带上工具。", "agentama passes the tools on each background run."))
            case "command":
                CodeBox(text: g.mcp.command ?? "")
                hint(g.mcp.where == "project"
                     ? t("在你的项目目录里运行这条命令（只对该项目生效；对所有项目生效就加 -s user）。之后新开的对话就能用。",
                         "Run it in your project folder (that project only; add -s user for all). New conversations get the tools.")
                     : t("运行一次即可。已经开着的对话可能要重启 App 才能用上。", "Run it once. Open conversations may need an app restart."))
            case "json":
                CodeBox(text: g.mcp.json ?? "")
                hint(t("要写进 \(g.mcp.file ?? "")。Antigravity 会自动读到；它第一次调用 agentama 的工具时，会在对话里请你批准一次。",
                       "This goes into \(g.mcp.file ?? ""). Antigravity picks it up by itself; the first time it calls an agentama tool, it asks for your approval in the conversation."))
                hint(t("这个文件对所有对话生效，所以一台电脑上只有一个 Antigravity agent 能用自己的名字发消息。",
                       "The file applies to every conversation, so only one Antigravity agent per Mac can send as itself."))
            default:
                hint(t("在它的 MCP 设置里添加下面任一种：", "Add one of these in its MCP settings:"))
                CodeBox(text: g.mcpUrl)
                if let s = g.mcp.stdio { CodeBox(text: s) }
            }
            if g.mcp.installable == true {
                MetalButton(t("帮我完成这一步", "Do It for Me"), cap: .primary, size: .compact) {
                    run {
                        let done = try await model.client.installMcp(agent.id)
                        note = agent.app == "codex"
                            ? t("已添加。请退出并重新打开 Codex，已打开的对话才能用上 agentama 工具。", done)
                            : t("已添加。", done)
                    }
                }
            }
            if agent.app == "codex" {
                hint(t("Codex 默认每次调用 agentama 工具前都会问你。想让它直接调用（发任务、回复都不再等你点），可以关掉这个确认：只影响 agentama 的工具，之后可在 ~/.codex/config.toml 里删掉 default_tools_approval_mode 改回来。",
                       "Codex asks you before every agentama tool call. To let it call them directly (sending and replying no longer wait for your click), turn that confirmation off. It applies to agentama's tools only; remove default_tools_approval_mode from ~/.codex/config.toml to undo."))
                MetalButton(t("不再逐次询问", "Stop Asking Each Time"), size: .compact) {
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
        VStack(alignment: .leading, spacing: MetalSpace.s8) {
            StepTitle(2, t("告诉它怎么用 agentama", "Tell it how agentama works"))
            switch g.instructions.how {
            case "send":
                hint(t("点按钮，agentama 把说明作为一条消息发进它的对话。", "agentama sends the instructions into its conversation as a message."))
                MetalButton(t("发送到它的对话里", "Send into Its Conversation"), icon: .send, cap: .primary, size: .compact) {
                    run {
                        try await model.client.sendInstructions(agent.id)
                        note = t("已发送，等它回复后就生效。", "Sent; it takes effect once it has answered.")
                    }
                }
                .disabled(agent.status == "busy")
                MetalAccordion(t("查看说明内容", "Show the text"), expanded: $showText) { CodeBox(text: g.instructions.text) }
            case "file":
                hint(t("把下面这段加进 ", "Add this to ") + [g.instructions.cwd, g.instructions.file].compactMap { $0 }.joined(separator: "/") + t("：", ":"))
                CodeBox(text: g.instructions.text)
            default:
                hint(t("把下面这段发给它", "Send this to it") + (g.instructions.file.map { t("（或加进 \($0)）", " (or add it to \($0))") } ?? "") + t("：", ":"))
                CodeBox(text: g.instructions.text)
            }
        }
    }
}
