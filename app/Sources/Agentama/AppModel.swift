import AppKit
import Foundation
import UserNotifications

enum Connection: Equatable {
    case connecting
    case connected
    case failed(String)
}

/// The app's state: the hub's agents and tasks, kept live from the event stream.
@MainActor
final class AppModel: ObservableObject {
    @Published var state = HubState.empty
    /// Tasks the human put away; loaded with the state.
    @Published var archived: [TaskInfo] = []
    @Published var connection: Connection = .connecting
    @Published var selectedTask: Int?
    @Published var lastError: String?

    let client: HubClient
    let hubProcess = HubProcess()
    let notifier = Notifier()
    /// Opens a window by id (board, settings); set by the app delegate.
    var openWindow: ((String) -> Void)?
    /// Closes the menu bar panel; set by the app delegate.
    var closePanel: (() -> Void)?

    private var started = false
    private var refreshTask: Task<Void, Never>?

    init() {
        let url = UserDefaults.standard.string(forKey: "hubURL") ?? "http://127.0.0.1:7420"
        client = HubClient(base: URL(string: url)!)
        notifier.onOpen = { [weak self] taskId in
            Task { @MainActor in self?.show(task: taskId) }
        }

    }

    // ── derived

    var agents: [AgentInfo] { state.agents.filter { !$0.isHuman } }
    func agent(_ id: String) -> AgentInfo? { state.agents.first { $0.id == id } }
    func task(_ id: Int) -> TaskInfo? { state.tasks.first { $0.id == id } ?? archived.first { $0.id == id } }

    var queued: [TaskInfo] { state.tasks.filter { $0.status == "queued" }.sorted { $0.id < $1.id } }
    var working: [TaskInfo] { state.tasks.filter { $0.status == "working" && $0.toAgent != "human" }.sorted { $0.id < $1.id } }
    /// Tasks agents asked the human.
    var forYou: [TaskInfo] { state.tasks.filter { $0.status == "working" && $0.toAgent == "human" }.sorted { $0.id < $1.id } }
    /// Agents whose app waits for the human (e.g. a tool approval).
    var waitingApps: [AgentInfo] { agents.filter { $0.attention != nil } }
    var finished: [TaskInfo] { Array(state.tasks.filter { !$0.isOpen }.sorted { ($0.finishedAt ?? 0) > ($1.finishedAt ?? 0) }.prefix(30)) }
    /// Where an agent works right now: the project of its newest task in progress.
    func place(of agentId: String) -> Place? {
        state.tasks.filter { $0.toAgent == agentId && $0.status == "working" }.max { $0.id < $1.id }?.toPlace
    }
    func children(of id: Int) -> [TaskInfo] { state.tasks.filter { $0.parent == id }.sorted { $0.id < $1.id } }

    var needsYou: Int { forYou.count + waitingApps.count }
    var anyBusy: Bool { agents.contains { $0.status == "busy" } }

    // ── lifecycle

    func start() {
        guard !started else { return }
        started = true
        if DemoState.isOn {
            state = DemoState.make()
            connection = .connected
            return
        }
        notifier.setUp()
        Task { await self.run() }
    }

    /// Connect to the hub (starting it if needed), then follow its events; reconnect when it drops.
    private func run() async {
        var launched = false
        while true {
            if let s = try? await client.state() {
                state = s
                archived = (try? await client.archivedTasks()) ?? archived
                connection = .connected
                launched = false // if this hub goes away later, start one again
                do {
                    for try await ev in client.events() { handle(ev) }
                } catch {}
                connection = .connecting
            } else if hubProcess.isRunning {
                connection = .connecting // still starting up
            } else if !launched {
                launched = true
                connection = .connecting
                do {
                    try hubProcess.start()
                } catch {
                    connection = .failed(t("无法启动 agentama：", "Could not start agentama: ") + error.localizedDescription)
                }
            } else {
                let log = hubProcess.lastLog()
                connection = .failed(
                    t("agentama 后台没有启动成功。命令：", "agentama did not start. Command: ") + hubProcess.command + (log.isEmpty ? "" : "\n\n" + log)
                )
            }
            try? await Task.sleep(nanoseconds: 1_500_000_000)
        }
    }

    /// Try starting the hub again (after fixing what made it fail).
    func retry() {
        hubProcess.stop()
        connection = .connecting
        try? hubProcess.start()
    }

    func stop() {
        hubProcess.stop()
    }

    private func handle(_ ev: HubEvent) {
        notifier.handle(ev, model: self)
        if ev.type == "agent", let a = ev.agentInfo, let i = state.agents.firstIndex(where: { $0.id == a.id }) {
            state.agents[i] = a
            return
        }
        if ev.type == "task", let task = ev.task {
            if !task.isArchived { archived.removeAll { $0.id == task.id } }
            if let i = state.tasks.firstIndex(where: { $0.id == task.id }) { state.tasks[i] = task } else { state.tasks.insert(task, at: 0) }
            return
        }
        scheduleRefresh()
    }

    func scheduleRefresh() {
        refreshTask?.cancel()
        refreshTask = Task {
            try? await Task.sleep(nanoseconds: 150_000_000)
            if Task.isCancelled { return }
            await refresh()
        }
    }

    func refresh() async {
        if DemoState.isOn { return }
        if let s = try? await client.state() { state = s }
        if let a = try? await client.archivedTasks() { archived = a }
    }

    /// Put finished tasks away: the given ones, or all finished ones.
    /// An opened task that goes away closes once it did: if archiving fails, it stays open under the error.
    func archive(_ ids: [Int]? = nil) {
        let sel = selectedTask.flatMap { id in task(id).map { (id, $0) } }
        perform({ try await self.client.archive(tasks: ids) }, done: {
            if let (id, t) = sel, self.selectedTask == id, !t.isOpen, ids?.contains(id) ?? true { self.selectedTask = nil }
        })
    }

    func unarchive(_ id: Int) {
        perform { try await self.client.unarchive(task: id) }
    }

    // ── actions

    /// Runs a request; `done` only once it went through.
    func perform(_ work: @escaping () async throws -> Void, done: (() -> Void)? = nil) {
        Task {
            do {
                try await work()
                done?()
                lastError = nil
                await refresh()
            } catch {
                lastError = error.localizedDescription
            }
        }
    }

    func show(task id: Int?) {
        if let id { selectedTask = id }
        openWindow?("board")
        NSApp.activate(ignoringOtherApps: true)
    }

    /// Open the agent's conversation in its app: Codex has deep links to a thread; others open the app.
    func openConversation(agent id: String, session: String?) {
        guard let a = agent(id) else { return }
        if a.app == "codex", let s = session ?? a.session, let url = URL(string: "codex://threads/\(s)") {
            NSWorkspace.shared.open(url)
            return
        }
        let bundles = ["codex": "com.openai.codex", "antigravity": "com.google.antigravity", "claude-code": "com.anthropic.claudefordesktop"]
        if let b = bundles[a.app], let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: b) {
            NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
        }
    }
}

/// Native notifications for what needs the human. Driven by hub events only, never by old state.
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    var onOpen: ((Int?) -> Void)?
    private var told = Set<String>()
    private var attention: [String: String] = [:]
    private var available: Bool { Bundle.main.bundleIdentifier != nil }

    func setUp() {
        guard available else { return }
        let c = UNUserNotificationCenter.current()
        c.delegate = self
        c.requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    @MainActor
    func handle(_ ev: HubEvent, model: AppModel) {
        switch ev.type {
        case "task":
            guard let task = ev.task else { return }
            if task.fromAgent == "human", ["done", "failed"].contains(task.status) {
                once("done-\(task.id)") {
                    post(
                        task.status == "done" ? t("\(task.toAgent) 回复了 #\(task.id)", "\(task.toAgent) answered #\(task.id)")
                            : t("#\(task.id) 失败了", "#\(task.id) failed"),
                        Self.short(task.result ?? ""), task: task.id)
                }
            }
            if task.toAgent == "human", task.status == "working" {
                once("ask-\(task.id)") { post(t("\(task.fromAgent) 问你 #\(task.id)", "\(task.fromAgent) asks you #\(task.id)"), Self.short(task.text), task: task.id) }
            }
        case "agent":
            guard let a = ev.agentInfo else { return }
            let now = a.attention
            if let now, attention[a.id] != now {
                post(t("\(a.id) 在等你处理", "\(a.id) is waiting for you"), now, task: nil)
            }
            attention[a.id] = now
        case "stale":
            post(t("\(ev.agentId ?? "") 可能卡住了", "\(ev.agentId ?? "") may be stuck"),
                 t("已经工作了 \(Int(ev.minutes ?? 0)) 分钟还没结束。", "Working for \(Int(ev.minutes ?? 0)) min without finishing."), task: nil)
        case "pull_pending":
            post(t("\(ev.agentId ?? "") 有任务没领取", "\(ev.agentId ?? "") has something waiting"),
                 t("在它的对话里让它调用 agentama 的 wait 或 inbox。", "Ask it to call agentama's wait or inbox in its conversation."), task: nil)
        case "error":
            post(t("\(ev.agentId ?? "agentama") 出错了", "\(ev.agentId ?? "agentama"): error"), ev.error ?? "", task: nil)
        default:
            break
        }
    }

    private func once(_ key: String, _ fn: () -> Void) {
        if told.insert(key).inserted { fn() }
    }

    private func post(_ title: String, _ body: String, task: Int?) {
        guard available else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        if let task { content.userInfo = ["task": task] }
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }

    static func short(_ s: String) -> String {
        let one = s.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        return one.count > 160 ? String(one.prefix(160)) + "…" : one
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        onOpen?(response.notification.request.content.userInfo["task"] as? Int)
    }
}
