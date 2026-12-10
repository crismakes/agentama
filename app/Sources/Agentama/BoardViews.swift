import AppKit
import MetalUI
import SwiftUI

/// Height of the hidden title bar: the window's traffic lights sit in it, and it drags the window.
let titleStrip: CGFloat = 30

/// The board window: what to show on the left, the tasks in the middle, one task on the right.
struct BoardWindow: View {
    @EnvironmentObject var model: AppModel
    @State private var filter: BoardFilter = .active

    var body: some View {
        ZStack {
            PageBackground()
            VStack(spacing: 0) {
                HStack {
                    Spacer()
                    MetalLabel("agentama", style: .engraved)
                    Spacer()
                }
                .frame(height: titleStrip)
                if case .failed(let msg) = model.connection {
                    FailedView(message: msg)
                } else {
                    HStack(alignment: .top, spacing: MetalSpace.s12) {
                        BoardSidebar(filter: $filter).frame(width: 210)
                        TaskList(filter: filter).frame(width: 350)
                        detail.frame(maxWidth: .infinity)
                    }
                    .padding([.horizontal, .bottom], MetalSpace.s12)
                }
            }
            .ignoresSafeArea(.container, edges: .top) // the strip is the title bar
        }
        .frame(minWidth: 900, minHeight: 480)
        .errorDialog($model.lastError)
        .onAppear {
            Task {
                await model.refresh()
                follow(model.selectedTask)
            }
            if model.selectedTask == nil && model.needsYou > 0 { filter = .needsYou }
            follow(model.selectedTask)
        }
        .onChange(of: model.selectedTask) { _, id in follow(id) }
    }

    private var detail: some View {
        MetalSurface(.raiseLite, radius: .card) {
            Group {
                if let id = model.selectedTask, let task = model.task(id) {
                    TaskDetailView(task: task).id(task.id)
                } else {
                    MetalEmptyState(t("选一个任务", "Select a task"), description: t("它的内容、回复和子任务会显示在这里。", "Its text, answer and hand-offs show here."), icon: .task)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    /// A task opened from the panel or a notification: make sure the list shows it.
    private func follow(_ id: Int?) {
        guard let id, let task = model.task(id), !filter.contains(task, model: model) else { return }
        filter = task.isArchived ? .archived : task.isOpen ? (task.toAgent == "human" ? .needsYou : .active) : .finished
    }
}

enum BoardFilter: Hashable {
    case needsYou, active, finished, all, archived
    case agent(String)

    var title: String {
        switch self {
        case .needsYou: return t("等你处理", "Needs You")
        case .active: return t("进行中", "In Progress")
        case .finished: return t("已完成", "Finished")
        case .all: return t("全部任务", "All Tasks")
        case .archived: return t("已归档", "Archived")
        case .agent(let id): return id
        }
    }

    @MainActor
    func contains(_ task: TaskInfo, model: AppModel) -> Bool {
        switch self {
        case .archived: return task.isArchived
        case .needsYou: return task.toAgent == "human" && task.status == "working"
        case .active: return task.isOpen && task.toAgent != "human"
        case .finished: return !task.isOpen
        case .all: return true
        case .agent(let id): return task.fromAgent == id || task.toAgent == id
        }
    }
}

// ───────────────────────── sidebar

struct BoardSidebar: View {
    @EnvironmentObject var model: AppModel
    @Binding var filter: BoardFilter

    var body: some View {
        VStack(alignment: .leading, spacing: MetalSpace.s2) {
            row(.needsYou, .bell, model.needsYou)
            row(.active, .synced, model.queued.count + model.working.count)
            row(.finished, .check, 0)
            row(.all, .board, 0)
            row(.archived, .save, 0)

            MetalLabel(t("Agent", "Agents"), style: .engraved)
                .padding(.horizontal, MetalSpace.s12).padding(.top, MetalSpace.s20).padding(.bottom, MetalSpace.s4)
            ScrollView {
                VStack(alignment: .leading, spacing: MetalSpace.s2) {
                    ForEach(model.agents) { a in agentRow(a) }
                }
            }
            Spacer(minLength: 0)
            MetalButton(t("设置", "Settings"), icon: .settings, size: .compact) { model.openWindow?("settings") }
                .padding(.horizontal, MetalSpace.s4)
        }
    }

    private func row(_ f: BoardFilter, _ icon: MetalIconName, _ count: Int) -> some View {
        Button { filter = f } label: {
            MetalRow(.list, selected: filter == f) {
                MetalIcon(icon, size: 16).ink(filter == f ? .primary : .secondary)
            } text: {
                Text(f.title).metalType(MetalType.ui).ink(.primary)
            } trail: {
                if count > 0 { Text("\(count)").metalType(MetalType.readout).ink(.secondary) }
            }
        }
        .buttonStyle(.plain)
    }

    private func agentRow(_ a: AgentInfo) -> some View {
        let f = BoardFilter.agent(a.id)
        return Button { filter = f } label: {
            MetalRow(.list, selected: filter == f) {
                AgentLamp(a).led.frame(height: 16)
            } text: {
                VStack(alignment: .leading, spacing: 1) {
                    Text(a.id).metalType(MetalType.ui).ink(.primary)
                    if a.status == "busy", let p = model.place(of: a.id) {
                        Text(p.project).metalType(MetalType.meta).ink(.tertiary).lineLimit(1)
                    }
                }
            } trail: {
                Text(a.attention != nil ? t("等你", "needs you") : Labels.status(a.status)).metalType(MetalType.meta).ink(.tertiary)
            }
        }
        .buttonStyle(.plain)
        .help(Labels.app(a.app) + (model.place(of: a.id).map { "\n" + $0.folder } ?? ""))
    }
}

// ───────────────────────── task list

struct TaskList: View {
    @EnvironmentObject var model: AppModel
    let filter: BoardFilter
    @FocusState private var focused: Bool

    var body: some View {
        let tasks = (filter == .archived ? model.archived : model.state.tasks)
            .filter { filter.contains($0, model: model) }
            .sorted { a, b in a.isOpen != b.isOpen ? a.isOpen : (a.finishedAt ?? a.createdAt) > (b.finishedAt ?? b.createdAt) }
        MetalSurface(.raiseLite, radius: .card) {
            VStack(spacing: 0) {
                HStack(spacing: MetalSpace.s8) {
                    Text(filter.title).metalType(MetalType.display).ink(.primary).lineLimit(1)
                    Spacer(minLength: 0)
                    if filter != .archived {
                        MetalButton(t("归档已完成", "Archive Finished"), size: .compact) { model.archive() }
                            .help(t("把所有已完成的任务移到「已归档」", "Move every finished task to Archived"))
                            .disabled(model.finished.isEmpty)
                    }
                }
                .padding(.horizontal, MetalSpace.s16)
                .frame(height: 52)
                MetalRule(.horizontal).padding(.horizontal, MetalSpace.s12)
                ScrollViewReader { scroller in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: MetalSpace.s2) {
                            if filter == .needsYou && !model.waitingApps.isEmpty {
                                MetalLabel(t("应用在等你确认", "Apps waiting for you"), style: .engraved)
                                    .padding(.horizontal, MetalSpace.s12).padding(.top, MetalSpace.s8)
                                ForEach(model.waitingApps) { a in waitingRow(a) }
                            }
                            ForEach(tasks) { task in
                                Button {
                                    model.selectedTask = task.id
                                    focused = true
                                } label: {
                                    TaskRow(task: task, selected: model.selectedTask == task.id)
                                }
                                .buttonStyle(.plain)
                                .id(task.id)
                                .contextMenu {
                                    if task.isArchived {
                                        Button(t("恢复", "Unarchive")) { model.unarchive(task.id) }
                                    } else if !task.isOpen {
                                        Button(t("归档", "Archive")) { model.archive([task.id]) }
                                    }
                                }
                            }
                        }
                        .padding(MetalSpace.s8)
                    }
                    .onChange(of: model.selectedTask) { _, id in
                        if let id { withAnimation { scroller.scrollTo(id) } }
                    }
                }
                // Keys, like Mail: ↑/↓ move through the list, ⌫ puts the selected finished task away. Only the list
                // takes focus: MetalUI keys draw their focus ring when the nearest focusable view around them has it.
                .focusable()
                .focused($focused)
                .defaultFocus($focused, true)
                .focusEffectDisabled()
                .onKeyPress(.upArrow) { move(-1, in: tasks) }
                .onKeyPress(.downArrow) { move(1, in: tasks) }
                .onKeyPress(keys: [.delete, .deleteForward]) { _ in
                    if let id = model.selectedTask, let task = model.task(id), !task.isOpen, !task.isArchived {
                        model.archive([id])
                        return .handled
                    }
                    return .ignored
                }
                .overlay {
                    if tasks.isEmpty && !(filter == .needsYou && !model.waitingApps.isEmpty) {
                        MetalEmptyState(emptyText.0, description: emptyText.1, icon: emptyIcon).padding(MetalSpace.s24)
                    }
                }
            }
        }
        // After the window has handed its first focus to a button: the list takes it (and the keys).
        .onAppear { DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { focused = true } }
    }

    private func move(_ step: Int, in tasks: [TaskInfo]) -> KeyPress.Result {
        guard !tasks.isEmpty else { return .ignored }
        let i = tasks.firstIndex { $0.id == model.selectedTask }.map { $0 + step } ?? (step > 0 ? 0 : tasks.count - 1)
        model.selectedTask = tasks[min(max(i, 0), tasks.count - 1)].id
        return .handled
    }

    /// An app waiting for you (a tool approval): the row opens its conversation.
    private func waitingRow(_ a: AgentInfo) -> some View {
        Button { model.openConversation(agent: a.id, session: nil) } label: {
            MetalRow(.list) {
                MetalIcon(.bell, size: 16).foregroundStyle(Tint.orange)
            } text: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(a.attention ?? "").metalType(MetalType.ui).ink(.primary).lineLimit(2)
                    Text("\(a.id) · \(Labels.app(a.app))").metalType(MetalType.meta).ink(.tertiary)
                }
            } trail: {
                HStack(spacing: MetalSpace.s4) {
                    Text(t("去处理", "Open")).metalType(MetalType.meta)
                    MetalIcon(.external, size: 14)
                }
                .ink(.secondary)
            }
        }
        .buttonStyle(.plain)
    }

    private var emptyIcon: MetalIconName {
        switch filter {
        case .needsYou: return .bell
        case .archived: return .save
        default: return .task
        }
    }

    private var emptyText: (String, String?) {
        if model.state.tasks.isEmpty && filter != .archived {
            return (t("还没有任务", "No tasks yet"),
                    t("在任一 agent 的对话里说「用 tama 发给 codex …」，任务就会出现在这里。",
                      "Tell any agent \"use tama to send … to codex\" and the task shows up here."))
        }
        switch filter {
        case .needsYou: return (t("没有要你处理的事", "Nothing needs you"), nil)
        case .active: return (t("没有进行中的任务", "Nothing in progress"), nil)
        case .archived: return (t("没有归档的任务", "Nothing archived"), t("已完成的任务可以右键或按 ⌫ 归档。", "Archive a finished task with right-click or ⌫."))
        default: return (t("没有任务", "No tasks"), nil)
        }
    }
}

struct TaskRow: View {
    let task: TaskInfo
    var selected = false

    var body: some View {
        MetalRow(.list, selected: selected) {
            TaskLook(task).glyph.padding(.top, 1)
        } text: {
            VStack(alignment: .leading, spacing: 3) {
                Text(firstLine(task.text)).metalType(MetalType.ui).ink(.primary).lineLimit(2)
                HStack(spacing: MetalSpace.s4) {
                    Text("#\(task.id)").metalType(MetalType.readout).ink(.secondary)
                    Text("\(Labels.name(task.fromAgent)) → \(Labels.name(task.toAgent))")
                    if let p = task.toPlace ?? task.fromPlace {
                        Text("·")
                        Text(p.project).lineLimit(1).help(p.label + "\n" + p.folder)
                    }
                    Spacer(minLength: MetalSpace.s4)
                    Text(Labels.ago(task.finished ?? task.created))
                }
                .metalType(MetalType.meta).ink(.tertiary)
            }
        } trail: {
            EmptyView()
        }
        .contentShape(Rectangle())
    }
}

struct FailedView: View {
    @EnvironmentObject var model: AppModel
    let message: String

    var body: some View {
        MetalSurface(.raiseLite, radius: .card) {
            VStack(alignment: .leading, spacing: MetalSpace.s12) {
                HStack(spacing: MetalSpace.s8) {
                    MetalIcon(.warning, size: 20).foregroundStyle(Tint.orange)
                    Text(t("连不上 agentama 的后台服务", "Cannot reach agentama's background service")).metalType(MetalType.display).ink(.primary)
                }
                MetalWell(.field) {
                    ScrollView {
                        Text(message).metalType(MetalType.code).ink(.primary).textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(MetalSpace.s12)
                    }
                }
                Text(
                    t("agentama 的后台服务需要 Node.js 22.13 以上，并且 `agentama` 命令在 PATH 里（在仓库里运行 npm link）。日志：",
                      "agentama needs Node.js 22.13+ and the `agentama` command on PATH (run npm link in the repo). Log: ")
                        + model.hubProcess.logFile.path
                )
                .metalType(MetalType.body).ink(.secondary).textSelection(.enabled)
                MetalButton(t("重试", "Retry"), icon: .retry, cap: .primary) { model.retry() }
            }
            .padding(MetalSpace.s20)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .padding([.horizontal, .bottom], MetalSpace.s12)
    }
}

// ───────────────────────── one task

struct TaskDetailView: View {
    @EnvironmentObject var model: AppModel
    let task: TaskInfo
    @State private var answer = ""

    var body: some View {
        let look = TaskLook(task)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: MetalSpace.s12) {
                Text("#\(task.id)").metalType(MetalType.display).ink(.primary)
                MetalStatusBadge(Labels.status(of: task), led: look.lamp, tone: .quiet, gesture: look.gesture)
                Spacer()
                if task.isOpen {
                    MetalButton(t("取消任务", "Cancel Task"), icon: .stop, cap: .destructive, size: .compact) {
                        model.perform { try await model.client.cancel(task: task.id) }
                    }
                } else if task.isArchived {
                    MetalButton(t("恢复", "Unarchive"), icon: .undo, size: .compact) { model.unarchive(task.id) }
                } else {
                    MetalButton(t("归档", "Archive"), icon: .save, size: .compact) { model.archive([task.id]) }
                }
            }
            .padding(.horizontal, MetalSpace.s20)
            .frame(height: 52)
            MetalRule(.horizontal).padding(.horizontal, MetalSpace.s12)
            ScrollView {
                VStack(alignment: .leading, spacing: MetalSpace.s20) {
                    VStack(alignment: .leading, spacing: MetalSpace.s8) {
                        party(t("来自", "From"), task.fromAgent, task.fromSession, task.fromPlace)
                        party(t("交给", "To"), task.toAgent, task.toSession, task.toPlace)
                    }
                    if let p = task.parent {
                        MetalButton(t("属于任务 #\(p)", "Part of task #\(p)"), icon: .arrow, size: .compact) { model.selectedTask = p }
                    }
                    section(t("任务", "Task"), task.text)
                    if let r = task.result {
                        section(task.resultAuto ? t("回复（它这一轮的最后回答）", "Answer (its final output)") : t("回复", "Answer"), r)
                    }
                    let kids = model.children(of: task.id)
                    if !kids.isEmpty {
                        VStack(alignment: .leading, spacing: MetalSpace.s8) {
                            MetalLabel(t("它又派出的子任务", "Handed on"), style: .engraved)
                            VStack(spacing: MetalSpace.s2) {
                                ForEach(kids) { k in
                                    Button { model.selectedTask = k.id } label: { TaskRow(task: k) }.buttonStyle(.plain)
                                }
                            }
                        }
                    }
                    if task.toAgent == "human" && task.status == "working" {
                        VStack(alignment: .leading, spacing: MetalSpace.s8) {
                            MetalLabel(t("你的回复", "Your answer"), style: .engraved)
                            MetalTextBox(text: $answer)
                            HStack {
                                Spacer()
                                MetalButton(t("回复给 \(task.fromAgent)", "Answer \(task.fromAgent)"), icon: .send, cap: .primary) {
                                    let text = answer
                                    model.perform { try await model.client.reply(task: task.id, text: text) }
                                    answer = ""
                                }
                                .disabled(answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                    }
                }
                .padding(MetalSpace.s20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func party(_ label: String, _ agent: String, _ session: String?, _ place: Place?) -> some View {
        MetalWell(.field) {
            VStack(alignment: .leading, spacing: MetalSpace.s6) {
                HStack(alignment: .center, spacing: MetalSpace.s8) {
                    MetalLabel(label, style: .engraved).frame(width: 44, alignment: .leading)
                    Text(Labels.name(agent)).metalType(MetalType.title).ink(.primary)
                    if let a = model.agent(agent), !a.isHuman { Text(Labels.app(a.app)).metalType(MetalType.ui).ink(.secondary) }
                    Spacer(minLength: MetalSpace.s8)
                    if agent != "human" {
                        MetalButton(t("打开对话", "Open Conversation"), icon: .external, size: .compact) {
                            model.openConversation(agent: agent, session: session)
                        }
                    }
                }
                if let session {
                    HStack(spacing: MetalSpace.s6) {
                        Color.clear.frame(width: 44, height: 1)
                        Text(session).metalType(MetalType.readout).ink(.tertiary).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
                        MetalIconButton(t("复制对话 id", "Copy conversation id"), icon: .copy, variant: .mini) {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(session, forType: .string)
                        }
                        .help(t("复制对话 id", "Copy conversation id"))
                    }
                }
                if let place {
                    HStack(spacing: MetalSpace.s6) {
                        Color.clear.frame(width: 44, height: 1)
                        MetalIcon(.document, size: 14).ink(.tertiary)
                        Text(place.label).metalType(MetalType.meta).ink(.secondary).lineLimit(1).truncationMode(.middle)
                            .help(place.folder)
                        MetalIconButton(t("在 Finder 中显示", "Show in Finder"), icon: .external, variant: .mini) {
                            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: place.folder)])
                        }
                        .help(t("在 Finder 中显示", "Show in Finder"))
                    }
                }
            }
            .padding(MetalSpace.s12)
        }
    }

    private func section(_ title: String, _ body: String) -> some View {
        VStack(alignment: .leading, spacing: MetalSpace.s8) {
            MetalLabel(title, style: .engraved)
            MarkdownView(source: body)
                .padding(MetalSpace.s16)
                .background {
                    MetalSurface(.raiseSm, radius: .plate) { Color.clear }
                }
        }
    }
}
