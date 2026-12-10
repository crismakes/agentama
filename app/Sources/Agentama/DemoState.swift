import Foundation

/// `--demo`: made-up agents and tasks, for looking at every state of the UI without real work. The state is not
/// fetched, and `HubClient` refuses everything but reads, so no button changes the real service.
enum DemoState {
    static var isOn: Bool { CommandLine.arguments.contains("--demo") }

    static func make() -> HubState {
        let now = Date().timeIntervalSince1970 * 1000
        func ago(_ minutes: Double) -> Double { now - minutes * 60_000 }
        let repo = Place(folder: "/Users/me/Projects/agentama", project: "agentama", branch: "desk-view")
        func agent(_ id: String, _ app: String, _ status: String, attention: String? = nil) -> AgentInfo {
            AgentInfo(id: id, driver: app == "human" ? "human" : app == "claude-code" ? "pull" : app + "-desktop", app: app, cwd: nil, pushes: app != "claude-code",
                      mcpSeenAt: ago(1), status: status, busySince: status == "busy" ? ago(4) : nil, attention: attention,
                      pending: false, session: nil)
        }
        func task(_ id: Int, _ from: String, _ to: String, _ status: String, _ text: String, result: String? = nil,
                  created: Double, finished: Double? = nil) -> TaskInfo {
            TaskInfo(id: id, parent: nil, batch: nil, fromAgent: from, fromSession: nil, toAgent: to, toSession: nil,
                     text: text, status: status, result: result, resultAuto: false, resultSeen: true,
                     createdAt: ago(created), deliveredAt: ago(created), finishedAt: finished.map(ago),
                     fromPlace: repo, toPlace: repo)
        }
        return HubState(
            agents: [
                agent("claude", "claude-code", "idle"),
                agent("codex", "codex", "busy"),
                agent("antigravity", "antigravity", "busy", attention: t("批准调用 agentama 的 reply 工具", "Approve a call to agentama's reply tool")),
                agent("human", "human", "idle"),
            ],
            tasks: [
                task(44, "codex", "human", "working", t("旧的 tasks 表要不要删？迁移后已经没有代码读它了。", "Delete the old tasks table? Nothing reads it after the migration."), created: 2),
                task(45, "codex", "claude", "working", t("cancel 的测试写好了，帮我看看断言是否覆盖了子任务。", "The cancel tests are in; check the assertions cover open children."), created: 1),
                task(43, "claude", "codex", "working", t("给 hub 的 cancel 路径补单元测试，覆盖子任务还开着的情况。", "Add unit tests for the hub's cancel path, including open children."), created: 4),
                task(42, "claude", "antigravity", "working", t("审查 desk-view 分支：布局、按键、深色模式。", "Review the desk-view branch: layout, keys, dark mode."), created: 9),
                task(41, "human", "claude", "queued", t("整理 README 里菜单栏 app 的说明", "Tidy the README section on the menu bar app"), created: 1),
                task(40, "antigravity", "codex", "done", t("合并 main 后的编译错误已修", "Fix the build after merging main"), result: t("已修，提交 3f2a1c0。", "Fixed in 3f2a1c0."), created: 50, finished: 31),
                task(39, "claude", "codex", "failed", t("跑一遍端到端测试", "Run the end-to-end tests"), result: t("Node 版本太旧。", "Node is too old."), created: 80, finished: 72),
                task(38, "claude", "antigravity", "done", t("查一下 Antigravity 2.39 的项目 API", "Look into Antigravity 2.39's project API"), result: t("见 CLAUDE.md。", "See CLAUDE.md."), created: 200, finished: 150),
            ],
            hubUrl: "http://127.0.0.1:7420", configPath: nil, language: isChinese ? "zh" : "en")
    }
}
