import AppKit
import MetalUI
import SwiftUI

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

/// One task, as the plate a row opens into: who sent it to whom, the text, the answer, what it handed on.
struct TaskDetailView: View {
    @EnvironmentObject var model: AppModel
    let task: TaskInfo
    var close: (() -> Void)? = nil
    @State private var answer = ""
    @State private var contentHeight: CGFloat = 0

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
                    MetalButton(t("归档", "Archive"), icon: .tidy, size: .compact) { model.archive([task.id]) }
                }
                if let close {
                    MetalIconButton(t("关闭", "Close"), icon: .close) { close() }
                        .help(t("关闭（Esc）", "Close (Esc)"))
                }
            }
            .padding(.horizontal, MetalSpace.s20)
            .frame(height: 52)
            MetalRule(.horizontal).padding(.horizontal, MetalSpace.s12)
            ScrollView {
                VStack(alignment: .leading, spacing: MetalSpace.s20) {
                    Text(task.name).metalType(MetalType.title).ink(.primary).textSelection(.enabled)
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
                                    TaskLine(task: k) { model.selectedTask = k.id }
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
                                    // Cleared once the answer is through: if it fails, what you wrote stays.
                                    model.perform({ try await model.client.reply(task: task.id, text: text) },
                                                  done: { if answer == text { answer = "" } })
                                }
                                .disabled(answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                    }
                }
                .padding(MetalSpace.s20)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
            }
            // As tall as what it holds, scrolling only past the room the window gives it.
            .frame(maxHeight: contentHeight > 0 ? contentHeight : nil)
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
