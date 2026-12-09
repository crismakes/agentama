import AppKit
import SwiftUI

/// The menu bar panel: a glance at the agents and what is going on, like the system's own menu bar panels.
/// Everything else lives in the board and settings windows.
struct PanelView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            switch model.connection {
            case .failed(let msg):
                PanelFailed(message: msg)
            case .connecting where model.state.agents.isEmpty:
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(t("正在连接 agentama…", "Connecting to agentama…")).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, minHeight: 120)
            default:
                if model.agents.isEmpty {
                    PanelEmpty()
                } else {
                    AgentDots().padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 8)
                    Divider().padding(.horizontal, 10)
                    PanelTasks().frame(height: 300)
                }
            }
            Divider().padding(.horizontal, 10)
            VStack(spacing: 0) {
                MenuRow(title: t("打开看板", "Open Board")) { open("board") }
                MenuRow(title: t("设置…", "Settings…")) { open("settings") }
                Divider().padding(.horizontal, 10).padding(.vertical, 4)
                MenuRow(title: t("退出 agentama", "Quit agentama")) { NSApp.terminate(nil) }
            }
            .padding(.vertical, 5)
        }
        .frame(width: 340)
        .onAppear { Task { await model.refresh() } }
    }

    private func open(_ id: String) {
        NSApp.keyWindow?.close() // the panel itself
        model.openWindow?(id)
        NSApp.activate(ignoringOtherApps: true)
    }
}

/// One line of the agents' state: a dot and a name each.
struct AgentDots: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        HStack(spacing: 14) {
            ForEach(model.agents) { a in
                HStack(spacing: 5) {
                    Circle().fill(a.attention != nil ? .orange : statusColor(a.status)).frame(width: 7, height: 7)
                    Text(a.id).font(.callout)
                }
                .help("\(Labels.app(a.app)) · " + (a.attention != nil ? t("等你处理", "needs you") : Labels.status(a.status))
                      + (a.status == "busy" ? (model.place(of: a.id).map { " · " + $0.project } ?? "") : ""))
            }
            Spacer(minLength: 0)
        }
    }
}

struct PanelTasks: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let active = model.queued + model.working
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if model.needsYou > 0 {
                    PanelHeader(t("等你处理", "Needs You"))
                    ForEach(model.waitingApps) { a in
                        PanelRow(symbol: "hand.raised.fill", tint: .orange, title: a.attention ?? "", subtitle: "\(a.id) · \(Labels.app(a.app))") {
                            model.openConversation(agent: a.id, session: nil)
                        }
                    }
                    ForEach(model.forYou) { task in taskRow(task) }
                }
                PanelHeader(t("进行中", "In Progress"))
                if active.isEmpty {
                    Text(t("没有进行中的任务", "Nothing in progress")).font(.callout).foregroundStyle(.tertiary)
                        .padding(.horizontal, 14).padding(.vertical, 4)
                }
                ForEach(active) { task in taskRow(task) }
                if !model.finished.isEmpty {
                    PanelHeader(t("最近完成", "Recently Finished"), action: (t("全部清除", "Clear All"), { model.archive() }))
                    ForEach(model.finished.prefix(5)) { task in taskRow(task) }
                }
            }
            .padding(.bottom, 6)
        }
    }

    private func taskRow(_ task: TaskInfo) -> some View {
        let look = TaskLook(task)
        return PanelRow(symbol: look.symbol, tint: look.tint, title: firstLine(task.text),
                        subtitle: "\(Labels.name(task.fromAgent)) → \(Labels.name(task.toAgent))"
                            + ((task.toPlace ?? task.fromPlace).map { " · " + $0.project } ?? "")
                            + " · \(Labels.ago(task.finished ?? task.created))") {
            NSApp.keyWindow?.close()
            model.show(task: task.id)
        }
    }
}

struct PanelHeader: View {
    let title: String
    /// A small button on the right, like Notification Center's "Clear".
    var action: (String, () -> Void)?
    init(_ title: String, action: (String, () -> Void)? = nil) {
        self.title = title
        self.action = action
    }

    var body: some View {
        HStack {
            Text(title).font(.caption).fontWeight(.semibold).foregroundStyle(.secondary)
            Spacer()
            if let action {
                Button(action.0, action: action.1).buttonStyle(.borderless).font(.caption)
                    .help(t("移到看板的「已归档」", "Moves them to Archived in the board"))
            }
        }
        .padding(.horizontal, 14).padding(.top, 10).padding(.bottom, 3)
    }
}

/// A clickable row that highlights on hover, like a menu item.
struct PanelRow: View {
    let symbol: String
    let tint: Color
    let title: String
    let subtitle: String
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: symbol).foregroundStyle(tint).frame(width: 16).padding(.top, 1)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).lineLimit(1)
                    Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 8).padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 5).fill(hover ? Color.primary.opacity(0.09) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 6)
        .onHover { hover = $0 }
    }
}

struct MenuRow: View {
    let title: String
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Text(title)
                .foregroundStyle(hover ? Color.white : Color.primary)
                .padding(.horizontal, 8).padding(.vertical, 3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 4).fill(hover ? Color.accentColor : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 6)
        .onHover { hover = $0 }
    }
}

struct PanelEmpty: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "point.3.connected.trianglepath.dotted").font(.system(size: 28)).foregroundStyle(.secondary)
            Text(t("还没有接入任何应用", "No apps connected yet")).fontWeight(.medium)
            Text(t("接入 Claude Code、Codex、Antigravity，它们就能互相派活。", "Connect Claude Code, Codex or Antigravity so they can hand each other tasks."))
                .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button(t("接入…", "Connect…")) {
                NSApp.keyWindow?.close()
                model.openWindow?("settings")
                NSApp.activate(ignoringOtherApps: true)
            }
            .buttonStyle(.borderedProminent).padding(.top, 4)
        }
        .padding(20)
        .frame(maxWidth: .infinity)
    }
}

struct PanelFailed: View {
    @EnvironmentObject var model: AppModel
    let message: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(t("连不上 agentama 的后台服务", "Cannot reach agentama's background service"), systemImage: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange).fontWeight(.medium)
            Text(message).font(.caption).foregroundStyle(.secondary).lineLimit(6).textSelection(.enabled)
            Button(t("重试", "Retry")) { model.retry() }
        }
        .padding(14)
    }
}

// ───────────────────────── shared bits

func statusColor(_ s: String) -> Color {
    switch s {
    case "busy": return .blue
    case "idle": return .green
    case "listening": return .teal
    default: return .gray
    }
}

/// How a task's status looks: a symbol and a tint.
struct TaskLook {
    let symbol: String
    let tint: Color

    init(_ task: TaskInfo) {
        switch task.status {
        case "queued": (symbol, tint) = ("clock", .secondary)
        case "working" where task.toAgent == "human": (symbol, tint) = ("exclamationmark.bubble.fill", .orange)
        case "working": (symbol, tint) = ("arrow.triangle.2.circlepath", .blue)
        case "done": (symbol, tint) = ("checkmark.circle.fill", .green)
        case "failed": (symbol, tint) = ("xmark.octagon.fill", .red)
        default: (symbol, tint) = ("minus.circle", .secondary)
        }
    }
}

/// A task's first line as plain text: Markdown markers (`#`, `**`, list bullets) left out.
func firstLine(_ s: String) -> String {
    MarkdownBlock.plainFirstLine(s)
}
