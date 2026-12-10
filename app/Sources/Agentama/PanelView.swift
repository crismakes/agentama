import AppKit
import MetalUI
import SwiftUI

/// The menu bar panel's own surface: frosted MetalUI glass with room around it for its shadow.
struct PanelChrome: View {
    var body: some View {
        MetalSurface(.panel, radius: .card) {
            PanelView()
        }
        .padding(StatusBarController.shadowRoom)
    }
}

/// The menu bar panel: a glance at the agents and what is going on. Everything else lives in the board and
/// settings windows.
struct PanelView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            switch model.connection {
            case .failed(let msg):
                PanelFailed(message: msg)
            case .connecting where model.state.agents.isEmpty:
                Waiting(text: t("正在连接 agentama…", "Connecting to agentama…"))
                    .frame(maxWidth: .infinity, minHeight: 120)
            default:
                if model.agents.isEmpty {
                    PanelEmpty()
                } else {
                    AgentDots().padding(.horizontal, MetalSpace.s16).padding(.bottom, MetalSpace.s12)
                    MetalRule(.horizontal).padding(.horizontal, MetalSpace.s12)
                    PanelTasks().frame(height: 300)
                }
            }
            MetalRule(.horizontal).padding(.horizontal, MetalSpace.s12)
            HStack(spacing: MetalSpace.s8) {
                MetalButton(t("打开看板", "Open Board"), icon: .board, cap: .primary, size: .compact) { open("board") }
                MetalButton(t("设置", "Settings"), icon: .settings, size: .compact) { open("settings") }
                Spacer(minLength: 0)
                MetalIconButton(t("退出 agentama", "Quit agentama"), icon: .close) { NSApp.terminate(nil) }
                    .help(t("退出 agentama", "Quit agentama"))
            }
            .padding(MetalSpace.s12)
        }
        .frame(width: 340)
        .onAppear { Task { await model.refresh() } }
    }

    private var header: some View {
        HStack(spacing: MetalSpace.s8) {
            Text("agentama").metalType(MetalType.title).ink(.primary)
            Spacer(minLength: 0)
            switch model.connection {
            case .connected:
                if model.needsYou > 0 {
                    MetalStatusBadge(t("\(model.needsYou) 件等你", "\(model.needsYou) need you"), led: .waiting, tone: .quiet, gesture: .breathe)
                } else {
                    MetalStatusBadge(model.anyBusy ? t("工作中", "Working") : t("就绪", "Ready"), led: model.anyBusy ? .link : .live, tone: .quiet,
                                     gesture: model.anyBusy ? .breathe : nil)
                }
            case .connecting: MetalStatusBadge(t("连接中", "Connecting"), led: .waiting, tone: .quiet, gesture: .breathe)
            case .failed: MetalStatusBadge(t("未运行", "Not running"), led: .failed, tone: .quiet)
            }
        }
        .padding(.horizontal, MetalSpace.s16)
        .padding(.top, MetalSpace.s16)
        .padding(.bottom, MetalSpace.s12)
    }

    private func open(_ id: String) {
        model.closePanel?()
        model.openWindow?(id)
    }
}

/// One line of the agents' state: a lamp and a name each.
struct AgentDots: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: MetalSpace.s16) {
                ForEach(model.agents) { a in
                    HStack(spacing: MetalSpace.s6) {
                        AgentLamp(a).led
                        Text(a.id).metalType(MetalType.ui).ink(.primary)
                    }
                    .help("\(Labels.app(a.app)) · " + (a.attention != nil ? t("等你处理", "needs you") : Labels.status(a.status))
                          + (a.status == "busy" ? (model.place(of: a.id).map { " · " + $0.project } ?? "") : ""))
                }
            }
        }
    }
}

struct PanelTasks: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let active = model.queued + model.working
        ScrollView {
            VStack(alignment: .leading, spacing: MetalSpace.s2) {
                if model.needsYou > 0 {
                    PanelHeader(t("等你处理", "Needs You"))
                    ForEach(model.waitingApps) { a in
                        PanelRow(title: a.attention ?? "", subtitle: "\(a.id) · \(Labels.app(a.app))", glyph: {
                            MetalIcon(.bell, size: 16).foregroundStyle(Tint.orange)
                        }) {
                            model.closePanel?()
                            model.openConversation(agent: a.id, session: nil)
                        }
                    }
                    ForEach(model.forYou) { task in taskRow(task) }
                }
                PanelHeader(t("进行中", "In Progress"))
                if active.isEmpty {
                    Text(t("没有进行中的任务", "Nothing in progress")).metalType(MetalType.ui).ink(.tertiary)
                        .padding(.horizontal, MetalSpace.s16).padding(.vertical, MetalSpace.s4)
                }
                ForEach(active) { task in taskRow(task) }
                if !model.finished.isEmpty {
                    PanelHeader(t("最近完成", "Recently Finished"), action: (t("全部清除", "Clear All"), { model.archive() }))
                    ForEach(model.finished.prefix(5)) { task in taskRow(task) }
                }
            }
            .padding(.bottom, MetalSpace.s8)
        }
    }

    private func taskRow(_ task: TaskInfo) -> some View {
        PanelRow(title: firstLine(task.text),
                 subtitle: "\(Labels.name(task.fromAgent)) → \(Labels.name(task.toAgent))"
                     + ((task.toPlace ?? task.fromPlace).map { " · " + $0.project } ?? "")
                     + " · \(Labels.ago(task.finished ?? task.created))",
                 glyph: { TaskLook(task).glyph }) {
            model.closePanel?()
            model.show(task: task.id)
        }
    }
}

struct PanelHeader: View {
    let title: String
    /// A small key on the right, like Notification Center's "Clear".
    var action: (String, () -> Void)?
    init(_ title: String, action: (String, () -> Void)? = nil) {
        self.title = title
        self.action = action
    }

    var body: some View {
        HStack {
            MetalLabel(title, style: .engraved)
            Spacer()
            if let action {
                MetalButton(action.0, cap: .strip, action: action.1)
                    .help(t("移到看板的「已归档」", "Moves them to Archived in the board"))
            }
        }
        .padding(.horizontal, MetalSpace.s16).padding(.top, MetalSpace.s12).padding(.bottom, MetalSpace.s4)
    }
}

/// A clickable list row: MetalUI's row plate rises under the pointer.
struct PanelRow<Glyph: View>: View {
    let title: String
    let subtitle: String
    @ViewBuilder let glyph: () -> Glyph
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            MetalRow(.list) {
                glyph().padding(.top, 1)
            } text: {
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).metalType(MetalType.ui).ink(.primary).lineLimit(1)
                    Text(subtitle).metalType(MetalType.meta).ink(.tertiary).lineLimit(1)
                }
            } trail: {
                EmptyView()
            }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, MetalSpace.s8)
    }
}

struct PanelEmpty: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        MetalEmptyState(t("还没有接入任何应用", "No apps connected yet"),
                        description: t("接入 Claude Code、Codex、Antigravity，它们就能互相派活。",
                                       "Connect Claude Code, Codex or Antigravity so they can hand each other tasks."),
                        icon: .group) {
            MetalButton(t("接入…", "Connect…"), icon: .plus, cap: .primary) {
                model.closePanel?()
                model.openWindow?("settings")
            }
        }
        .padding(MetalSpace.s16)
        .frame(maxWidth: .infinity)
    }
}

struct PanelFailed: View {
    @EnvironmentObject var model: AppModel
    let message: String

    var body: some View {
        VStack(alignment: .leading, spacing: MetalSpace.s8) {
            HStack(spacing: MetalSpace.s6) {
                MetalIcon(.warning, size: 16).foregroundStyle(Tint.orange)
                Text(t("连不上 agentama 的后台服务", "Cannot reach agentama's background service")).metalType(MetalType.title).ink(.primary)
            }
            Text(message).metalType(MetalType.meta).ink(.secondary).lineLimit(6).textSelection(.enabled)
            MetalButton(t("重试", "Retry"), icon: .retry, size: .compact) { model.retry() }
        }
        .padding(.horizontal, MetalSpace.s16)
        .padding(.bottom, MetalSpace.s12)
    }
}
