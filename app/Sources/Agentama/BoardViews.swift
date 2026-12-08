import AppKit
import SwiftUI

/// What the menu bar panel (and the board window) shows: agents, then the board, a task, or a new task.
struct PanelView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            switch model.connection {
            case .failed(let msg):
                FailedView(message: msg)
            case .connecting where model.state.agents.isEmpty:
                VStack(spacing: 10) {
                    ProgressView()
                    Text(t("正在连接 agentama…", "Connecting to agentama…")).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            default:
                AgentStrip()
                Divider()
                if let id = model.selectedTask, let task = model.task(id) {
                    TaskDetailView(task: task)
                } else if model.agents.isEmpty {
                    EmptyTeamView()
                } else {
                    BoardView()
                }
            }
            if let err = model.lastError {
                Divider()
                HStack {
                    Image(systemName: "exclamationmark.circle").foregroundStyle(.red)
                    Text(err).font(.callout).lineLimit(2)
                    Spacer()
                    Button(t("知道了", "OK")) { model.lastError = nil }.buttonStyle(.borderless)
                }
                .padding(.horizontal, 12).padding(.vertical, 6)
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .onAppear { Task { await model.refresh() } }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Text("agentama").font(.headline)
            if case .connected = model.connection {} else if case .connecting = model.connection {
                Text(t("连接中", "connecting")).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            Button {
                openWindow(id: "connect")
                NSApp.activate(ignoringOtherApps: true)
            } label: { Label(t("接入", "Connect"), systemImage: "link") }
            Menu {
                Button(t("在窗口中打开看板", "Open board in a window")) {
                    openWindow(id: "board")
                    NSApp.activate(ignoringOtherApps: true)
                }
                Button(t("刷新", "Refresh")) { Task { await model.refresh() } }
                Divider()
                Button(t("退出 agentama", "Quit agentama")) { NSApp.terminate(nil) }
            } label: { Image(systemName: "ellipsis.circle") }
                .menuStyle(.borderlessButton)
                .fixedSize()
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }
}

struct FailedView: View {
    @EnvironmentObject var model: AppModel
    let message: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(t("连不上 agentama", "Cannot reach agentama"), systemImage: "exclamationmark.triangle").font(.title3)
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

struct EmptyTeamView: View {
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "point.3.connected.trianglepath.dotted").font(.system(size: 40)).foregroundStyle(.secondary)
            Text(t("还没有接入任何 agent", "No agents connected yet")).font(.title3)
            Text(t("把 Codex、Antigravity、Claude Code 里的对话接进来，它们就能互相派活、回消息。",
                   "Connect conversations in Codex, Antigravity or Claude Code, and they can hand each other tasks."))
                .foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 420)
            Button(t("接入第一个 agent", "Connect the first agent")) {
                openWindow(id: "connect")
                NSApp.activate(ignoringOtherApps: true)
            }
            .buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// ───────────────────────── agents

func statusColor(_ s: String) -> Color {
    switch s {
    case "busy": return .blue
    case "idle": return .green
    case "listening": return .teal
    default: return .gray
    }
}

struct AgentStrip: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(model.agents) { a in
                    HStack(spacing: 6) {
                        Circle().fill(a.attention != nil ? .orange : statusColor(a.status)).frame(width: 8, height: 8)
                        Text(a.id).fontWeight(.medium)
                        Text(a.attention != nil ? t("等你处理", "needs you") : Labels.status(a.status)).foregroundStyle(.secondary)
                    }
                    .font(.callout)
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .background(RoundedRectangle(cornerRadius: 7).fill(Color.primary.opacity(0.06)))
                    .help(Labels.app(a.app) + (a.session.map { " · " + $0 } ?? ""))
                    .onTapGesture { model.openConversation(agent: a.id, session: nil) }
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 8)
        }
    }
}

// ───────────────────────── board

struct BoardView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let active = model.queued + model.working
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 8) {
                if model.needsYou > 0 {
                    SectionTitle(title: t("等你处理", "Needs you"), count: model.needsYou, accent: .orange)
                    ForEach(model.waitingApps) { AttentionCard(agent: $0) }
                    ForEach(model.forYou) { TaskCard(task: $0) }
                }
                SectionTitle(title: t("进行中", "In progress"), count: active.count)
                if active.isEmpty {
                    Text(model.finished.isEmpty
                         ? t("还没有任务。在任一 agent 的对话里说「用 tama 发给 codex …」，任务就会出现在这里。",
                             "No tasks yet. Tell any agent \"use tama to send … to codex\" and the task shows up here.")
                         : t("没有进行中的任务。", "Nothing in progress."))
                        .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        .padding(.vertical, 4)
                }
                ForEach(active) { TaskCard(task: $0) }
                if !model.finished.isEmpty {
                    SectionTitle(title: t("已完成", "Finished"), count: model.finished.count).padding(.top, 6)
                    ForEach(model.finished) { TaskCard(task: $0) }
                }
            }
            .padding(12)
        }
    }
}

struct SectionTitle: View {
    let title: String
    let count: Int
    var accent: Color? = nil

    var body: some View {
        HStack(spacing: 6) {
            Text(title).font(.subheadline).fontWeight(.semibold).foregroundStyle(accent ?? .primary)
            Text("\(count)").font(.caption).foregroundStyle(.secondary)
        }
    }
}

struct TaskCard: View {
    @EnvironmentObject var model: AppModel
    let task: TaskInfo

    private var tint: Color {
        switch task.status {
        case "failed": return .red
        case "canceled": return .gray
        case "done": return .green
        case "working": return task.toAgent == "human" ? .orange : .blue
        default: return .secondary
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 4) {
                Text("#\(task.id)").font(.caption).monospacedDigit().foregroundStyle(.secondary)
                Text("\(Labels.name(task.fromAgent)) → \(Labels.name(task.toAgent))").font(.caption).fontWeight(.medium)
                Spacer(minLength: 0)
                if task.batch != nil { Image(systemName: "square.stack").font(.caption2).foregroundStyle(.secondary).help(t("一起派出的任务", "Sent together")) }
                if task.parent != nil { Image(systemName: "arrow.turn.down.right").font(.caption2).foregroundStyle(.secondary).help(t("子任务 #", "Sub-task of #") + "\(task.parent!)") }
            }
            Text(task.text).font(.callout).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
            HStack {
                Text(Labels.status(of: task)).font(.caption2).foregroundStyle(tint)
                Spacer()
                Text(Labels.ago(task.finished ?? task.created)).font(.caption2).foregroundStyle(.secondary)
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color(nsColor: .controlBackgroundColor)))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(tint.opacity(0.35)))
        .contentShape(Rectangle())
        .onTapGesture { model.selectedTask = task.id }
    }
}

struct AttentionCard: View {
    @EnvironmentObject var model: AppModel
    let agent: AgentInfo

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Image(systemName: "hand.raised.fill").foregroundStyle(.orange)
                Text(agent.id).fontWeight(.medium)
                Text(Labels.app(agent.app)).font(.caption).foregroundStyle(.secondary)
            }
            Text(agent.attention ?? "").font(.callout).lineLimit(3)
            Button(t("去处理", "Open")) { model.openConversation(agent: agent.id, session: nil) }.controlSize(.small)
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.orange.opacity(0.12)))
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
                Button { model.selectedTask = nil } label: { Label(t("看板", "Board"), systemImage: "chevron.left") }.buttonStyle(.borderless)
                Spacer()
                Text("#\(task.id)").font(.headline)
                Text(Labels.status(of: task)).foregroundStyle(.secondary)
                Spacer()
                if task.isOpen {
                    Button(t("取消任务", "Cancel task"), role: .destructive) { model.perform { try await model.client.cancel(task: task.id) } }
                }
            }
            .padding(12)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    party(t("来自", "From"), task.fromAgent, task.fromSession)
                    party(t("交给", "To"), task.toAgent, task.toSession)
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

    private func party(_ label: String, _ agent: String, _ session: String?) -> some View {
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
            Text(body).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                .padding(10).background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.05)))
        }
    }
}
