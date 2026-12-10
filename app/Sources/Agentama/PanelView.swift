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

/// The menu bar panel: the desk in small. The same capsule on top, the agents as small devices, then what needs
/// you, what is out and what came back, as rows of a gathered panel. A strip of tools at the foot.
struct PanelView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            PanelCapsule()
                .frame(maxWidth: .infinity)
                .padding(.top, MetalSpace.s16)
                .padding(.bottom, MetalSpace.s12)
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
                    PanelDevices().padding(.horizontal, MetalSpace.s12)
                    PanelTasks().frame(height: 300)
                }
            }
            MetalToolbar(t("agentama", "agentama")) {
                MetalToolButton(t("打开工作台", "Open Desk"), icon: .board) { open("board") }
                MetalToolButton(t("设置", "Settings"), icon: .settings) { open("settings") }
                MetalToolbarSeparator()
                MetalToolButton(t("退出 agentama", "Quit agentama"), icon: .close) { NSApp.terminate(nil) }
            }
            .frame(maxWidth: .infinity)
            .padding(MetalSpace.s12)
        }
        .frame(width: 348)
        .onAppear { Task { await model.refresh() } }
    }

    private func open(_ id: String) {
        model.closePanel?()
        model.openWindow?(id)
    }
}

/// The desk's island, at rest: the same capsule (lamp, name, one fact), with nothing to open here.
private struct PanelCapsule: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let (lamp, gesture, words) = tone
        MetalSurface(.chrome, radius: .pill) {
            HStack(spacing: MetalSpace.s8) {
                MetalLED(lamp, gesture: gesture)
                Text("agentama").metalType(MetalType.ui).ink(.primary)
                MetalLabel(detail, style: .readoutDim)
            }
            .padding(.horizontal, MetalSpace.s16)
            .frame(height: 34)
        }
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("agentama. \(detail). \(words)")
    }

    private var detail: String {
        switch model.connection {
        case .failed: return t("离线", "Offline")
        case .connecting: return t("连接中", "Connecting")
        case .connected:
            let busy = model.queued.count + model.working.count
            let parts = [busy > 0 ? t("\(busy) 在做", "\(busy) working") : nil,
                         model.needsYou > 0 ? t("\(model.needsYou) 等你", "\(model.needsYou) need you") : nil].compactMap { $0 }
            return parts.isEmpty ? t("空闲", "Idle") : parts.joined(separator: " · ")
        }
    }

    private var tone: (MetalLEDKind, MetalLampGesture, String) {
        switch model.connection {
        case .failed: return (.failed, .blink2, t("离线", "offline"))
        case .connecting: return (.off, .steady, t("连接中", "connecting"))
        case .connected: return model.anyBusy ? (.waiting, .breathe, t("在做", "working")) : (.live, .steady, t("在线", "ready"))
        }
    }
}

/// The agents as small devices: app, name, lamp and its word.
private struct PanelDevices: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 100), spacing: MetalSpace.s8)], spacing: MetalSpace.s8) {
            ForEach(model.agents) { a in DeviceTile(agent: a) }
        }
    }
}

private struct DeviceTile: View {
    @EnvironmentObject var model: AppModel
    let agent: AgentInfo

    var body: some View {
        let lamp = AgentLamp(agent)
        MetalSurface(.raiseSm, radius: .plate) {
            VStack(alignment: .leading, spacing: MetalSpace.s6) {
                HStack(spacing: MetalSpace.s6) {
                    AppIcon(app: agent.app, size: 16)
                    Text(agent.id).metalType(MetalType.ui).ink(.primary).lineLimit(1)
                }
                HStack(spacing: MetalSpace.s6) {
                    lamp.led
                    Text(lamp.words).metalType(MetalType.meta).ink(.secondary).lineLimit(1)
                }
            }
            .padding(MetalSpace.s8)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .help(hint)
    }

    private var hint: String {
        var lines = [Labels.app(agent.app)]
        if let need = agent.attention { lines.append(need) }
        if agent.status == "busy", let place = model.place(of: agent.id) { lines.append(place.label) }
        return lines.joined(separator: "\n")
    }
}

struct PanelTasks: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let active = model.queued + model.working
        ScrollView {
            VStack(alignment: .leading, spacing: MetalSpace.s2) {
                if model.needsYou > 0 {
                    PanelHeader(t("等你处理", "Needs you"), count: model.needsYou)
                    ForEach(model.waitingApps) { a in
                        PanelRow(title: a.attention ?? "", subtitle: t("\(a.id) 在 \(Labels.app(a.app)) 里等你批准", "\(a.id) waits in \(Labels.app(a.app))"),
                                 glyph: { AgentLamp(a).led }) {
                            model.closePanel?()
                            model.openConversation(agent: a.id, session: nil)
                        }
                    }
                    ForEach(model.forYou) { task in taskRow(task) }
                }
                PanelHeader(t("进行中", "In progress"), count: active.count)
                if active.isEmpty {
                    Text(t("没有交出去的任务", "Nothing handed out")).metalType(MetalType.meta).ink(.tertiary)
                        .padding(.horizontal, MetalSpace.s20).padding(.vertical, MetalSpace.s4)
                }
                ForEach(active) { task in taskRow(task) }
                if !model.finished.isEmpty {
                    PanelHeader(t("最近完成", "Just finished"), count: nil,
                                action: (t("全部归档", "Archive All"), { model.archive() }))
                    ForEach(model.finished.prefix(4)) { task in taskRow(task) }
                }
            }
            .padding(.bottom, MetalSpace.s8)
        }
    }

    private func taskRow(_ task: TaskInfo) -> some View {
        PanelRow(title: firstLine(task.text),
                 subtitle: Labels.status(of: task) + " · \(Labels.name(task.fromAgent)) → \(Labels.name(task.toAgent)) · \(Labels.ago(task.finished ?? task.created))",
                 glyph: { TaskLook(task).led }) {
            model.closePanel?()
            model.show(task: task.id)
        }
    }
}

struct PanelHeader: View {
    let title: String
    let count: Int?
    /// A strip key on the right, as on the island's panel.
    var action: (String, () -> Void)?
    init(_ title: String, count: Int?, action: (String, () -> Void)? = nil) {
        self.title = title
        self.count = count
        self.action = action
    }

    var body: some View {
        HStack(spacing: MetalSpace.s8) {
            MetalLabel(title, style: .engraved)
            if let count, count > 0 { Text("\(count)").metalType(MetalType.readout).ink(.tertiary) }
            Spacer()
            if let action {
                MetalButton(action.0, icon: .tidy, cap: .strip, action: action.1)
                    .help(t("移到工作台的「已归档」", "Moves them to Archived on the desk"))
            }
        }
        .padding(.horizontal, MetalSpace.s20).padding(.top, MetalSpace.s12).padding(.bottom, MetalSpace.s4)
    }
}

/// A row of a gathered panel: MetalUI's panel row rises under the pointer.
struct PanelRow<Glyph: View>: View {
    let title: String
    let subtitle: String
    @ViewBuilder let glyph: () -> Glyph
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            MetalRow(.panel) {
                glyph().frame(height: 18)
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
            MetalButton(t("接入应用", "Connect Apps"), icon: .plus, cap: .primary) {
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
