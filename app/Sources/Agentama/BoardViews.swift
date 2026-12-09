import AppKit
import SwiftUI

/// The board window: what to show on the left, the tasks in the middle, one task on the right.
struct BoardWindow: View {
    @EnvironmentObject var model: AppModel
    @State private var filter: BoardFilter? = .active

    var body: some View {
        Group {
            if case .failed(let msg) = model.connection {
                FailedView(message: msg)
            } else {
                NavigationSplitView {
                    sidebar.navigationSplitViewColumnWidth(min: 170, ideal: 190)
                } content: {
                    TaskList(filter: filter ?? .active).navigationSplitViewColumnWidth(min: 260, ideal: 320)
                } detail: {
                    if let id = model.selectedTask, let task = model.task(id) {
                        TaskDetailView(task: task)
                    } else {
                        Text(t("选一个任务", "Select a task")).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .toolbar {
            ToolbarItem {
                Button { model.openWindow?("settings") } label: { Label(t("设置", "Settings"), systemImage: "gearshape") }
                    .help(t("设置", "Settings"))
            }
        }
        .alert(t("出错了", "Something went wrong"), isPresented: Binding(get: { model.lastError != nil }, set: { if !$0 { model.lastError = nil } })) {
            Button(t("好", "OK")) { model.lastError = nil }
        } message: { Text(model.lastError ?? "") }
        .onAppear {
            Task {
                await model.refresh()
                follow(model.selectedTask)
            }
            if model.selectedTask == nil && model.needsYou > 0 { filter = .needsYou }
            follow(model.selectedTask)
        }
        .onChange(of: model.selectedTask) { follow($0) }
    }

    /// A task opened from the panel or a notification: make sure the list shows it.
    private func follow(_ id: Int?) {
        guard let id, let task = model.task(id), let f = filter, !f.contains(task, model: model) else { return }
        filter = task.isArchived ? .archived : task.isOpen ? (task.toAgent == "human" ? .needsYou : .active) : .finished
    }

    private var sidebar: some View {
        List(selection: $filter) {
            Section {
                row(.needsYou, t("等你处理", "Needs You"), "exclamationmark.bubble", model.needsYou)
                row(.active, t("进行中", "In Progress"), "arrow.triangle.2.circlepath", model.queued.count + model.working.count)
                row(.finished, t("已完成", "Finished"), "checkmark.circle", 0)
                row(.all, t("全部", "All"), "tray.full", 0)
                row(.archived, t("已归档", "Archived"), "archivebox", 0)
            }
            Section(t("Agent", "Agents")) {
                ForEach(model.agents) { a in
                    HStack(spacing: 7) {
                        Circle().fill(a.attention != nil ? .orange : statusColor(a.status)).frame(width: 7, height: 7)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(a.id)
                            if a.status == "busy", let p = model.place(of: a.id) {
                                Text(p.project).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        Spacer()
                        Text(a.attention != nil ? t("等你", "needs you") : Labels.status(a.status)).font(.caption).foregroundStyle(.secondary)
                    }
                    .tag(BoardFilter.agent(a.id))
                    .help(Labels.app(a.app) + (model.place(of: a.id).map { "\n" + $0.folder } ?? ""))
                }
            }
        }
        .listStyle(.sidebar)
    }

    private func row(_ f: BoardFilter, _ title: String, _ symbol: String, _ badge: Int) -> some View {
        Label(title, systemImage: symbol).badge(badge).tag(f)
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

struct TaskList: View {
    @EnvironmentObject var model: AppModel
    let filter: BoardFilter

    var body: some View {
        let tasks = (filter == .archived ? model.archived : model.state.tasks)
            .filter { filter.contains($0, model: model) }
            .sorted { a, b in a.isOpen != b.isOpen ? a.isOpen : (a.finishedAt ?? a.createdAt) > (b.finishedAt ?? b.createdAt) }
        List(selection: $model.selectedTask) {
            if filter == .needsYou && !model.waitingApps.isEmpty {
                Section(t("应用在等你确认", "Apps waiting for you")) {
                    ForEach(model.waitingApps) { a in
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "hand.raised.fill").foregroundStyle(.orange)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(a.attention ?? "").lineLimit(2)
                                Text("\(a.id) · \(Labels.app(a.app))").font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button(t("去处理", "Open")) { model.openConversation(agent: a.id, session: nil) }.controlSize(.small)
                        }
                        .padding(.vertical, 3)
                    }
                }
            }
            ForEach(tasks) { task in
                TaskRow(task: task).tag(task.id)
                    .contextMenu {
                        if task.isArchived {
                            Button(t("恢复", "Unarchive")) { model.unarchive(task.id) }
                        } else if !task.isOpen {
                            Button(t("归档", "Archive")) { model.archive([task.id]) }
                        }
                    }
            }
        }
        .onDeleteCommand {
            // ⌫ puts the selected finished task away, like Mail.
            if let id = model.selectedTask, let task = model.task(id), !task.isOpen, !task.isArchived { model.archive([id]) }
        }
        .toolbar {
            if filter != .archived {
                ToolbarItem {
                    Button { model.archive() } label: { Label(t("归档所有已完成", "Archive All Finished"), systemImage: "archivebox") }
                        .help(t("把所有已完成的任务移到「已归档」", "Move every finished task to Archived"))
                        .disabled(model.finished.isEmpty)
                }
            }
        }
        .overlay {
            if tasks.isEmpty && !(filter == .needsYou && !model.waitingApps.isEmpty) {
                Text(emptyText).foregroundStyle(.secondary).multilineTextAlignment(.center).padding(30)
            }
        }
        .navigationTitle(filter.title)
    }

    private var emptyText: String {
        if model.state.tasks.isEmpty && filter != .archived {
            return t("还没有任务。在任一 agent 的对话里说「用 tama 发给 codex …」，任务就会出现在这里。",
                     "No tasks yet. Tell any agent \"use tama to send … to codex\" and the task shows up here.")
        }
        switch filter {
        case .needsYou: return t("没有要你处理的事", "Nothing needs you")
        case .active: return t("没有进行中的任务", "Nothing in progress")
        case .archived: return t("没有归档的任务。已完成的任务可以右键或按 ⌫ 归档。", "Nothing archived. Archive a finished task with right-click or ⌫.")
        default: return t("没有任务", "No tasks")
        }
    }
}

struct TaskRow: View {
    let task: TaskInfo

    var body: some View {
        let look = TaskLook(task)
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: look.symbol).foregroundStyle(look.tint).frame(width: 16).padding(.top, 1)
            VStack(alignment: .leading, spacing: 2) {
                Text(firstLine(task.text)).lineLimit(2)
                HStack(spacing: 4) {
                    Text("#\(task.id)").monospacedDigit()
                    Text("·")
                    Text("\(Labels.name(task.fromAgent)) → \(Labels.name(task.toAgent))")
                    if let p = task.toPlace ?? task.fromPlace {
                        Text("·")
                        Label(p.project, systemImage: "folder").labelStyle(.titleAndIcon).lineLimit(1)
                            .help(p.label + "\n" + p.folder)
                    }
                    Spacer(minLength: 4)
                    Text(Labels.ago(task.finished ?? task.created))
                }
                .font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 3)
    }
}

struct FailedView: View {
    @EnvironmentObject var model: AppModel
    let message: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(t("连不上 agentama 的后台服务", "Cannot reach agentama's background service"), systemImage: "exclamationmark.triangle").font(.title3)
            ScrollView {
                Text(message).font(.system(.callout, design: .monospaced)).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
            }
            Text(
                t("agentama 的后台服务需要 Node.js 22.13 以上，并且 `agentama` 命令在 PATH 里（在仓库里运行 npm link）。日志：",
                  "agentama needs Node.js 22.13+ and the `agentama` command on PATH (run npm link in the repo). Log: ")
                    + model.hubProcess.logFile.path
            )
            .font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
            Button(t("重试", "Retry")) { model.retry() }
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

// ───────────────────────── one task

struct TaskDetailView: View {
    @EnvironmentObject var model: AppModel
    let task: TaskInfo
    @State private var answer = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("#\(task.id)").font(.headline)
                Text(Labels.status(of: task)).foregroundStyle(TaskLook(task).tint)
                Spacer()
                if task.isOpen {
                    Button(t("取消任务", "Cancel task"), role: .destructive) { model.perform { try await model.client.cancel(task: task.id) } }
                } else if task.isArchived {
                    Button(t("恢复", "Unarchive")) { model.unarchive(task.id) }
                } else {
                    Button(t("归档", "Archive")) { model.archive([task.id]) }
                }
            }
            .padding(12)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    party(t("来自", "From"), task.fromAgent, task.fromSession, task.fromPlace)
                    party(t("交给", "To"), task.toAgent, task.toSession, task.toPlace)
                    if let p = task.parent {
                        Button(t("属于任务 #\(p)", "Part of task #\(p)")) { model.selectedTask = p }.buttonStyle(.link)
                    }
                    section(t("任务", "Task"), task.text)
                    if let r = task.result {
                        section(task.resultAuto ? t("回复（它这一轮的最后回答）", "Answer (its final output)") : t("回复", "Answer"), r)
                    }
                    let kids = model.children(of: task.id)
                    if !kids.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(t("它又派出的子任务", "Handed on")).font(.subheadline).fontWeight(.semibold)
                            ForEach(kids) { k in
                                Button("#\(k.id) → \(Labels.name(k.toAgent))  ·  \(Labels.taskStatus(k.status))") { model.selectedTask = k.id }.buttonStyle(.link)
                            }
                        }
                    }
                    if task.toAgent == "human" && task.status == "working" {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(t("你的回复", "Your answer")).font(.subheadline).fontWeight(.semibold)
                            TextEditor(text: $answer).font(.body).frame(minHeight: 80)
                                .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.secondary.opacity(0.3)))
                            Button(t("回复给 \(task.fromAgent)", "Answer \(task.fromAgent)")) {
                                let text = answer
                                model.perform { try await model.client.reply(task: task.id, text: text) }
                                answer = ""
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func party(_ label: String, _ agent: String, _ session: String?, _ place: Place?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            partyLine(label, agent, session)
            if let place {
                HStack(spacing: 6) {
                    Color.clear.frame(width: 40, height: 1)
                    Label(place.label, systemImage: "folder").foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                        .help(place.folder)
                    Button(t("在 Finder 中显示", "Show in Finder")) {
                        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: place.folder)])
                    }
                    .buttonStyle(.link)
                }
            }
        }
    }

    private func partyLine(_ label: String, _ agent: String, _ session: String?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label).foregroundStyle(.secondary).frame(width: 40, alignment: .leading)
            Text(Labels.name(agent)).fontWeight(.medium)
            if let a = model.agent(agent), !a.isHuman { Text(Labels.app(a.app)).foregroundStyle(.secondary) }
            if let session {
                Text(session).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary).textSelection(.enabled).lineLimit(1)
                Button { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(session, forType: .string) } label: { Image(systemName: "doc.on.doc") }
                    .buttonStyle(.borderless).help(t("复制对话 id", "Copy conversation id"))
            }
            if agent != "human" {
                Button(t("打开对话", "Open conversation")) { model.openConversation(agent: agent, session: session) }.buttonStyle(.link)
            }
        }
    }

    private func section(_ title: String, _ body: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.subheadline).fontWeight(.semibold)
            MarkdownView(source: body)
                .padding(10).background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.05)))
        }
    }
}
