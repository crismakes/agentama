import Foundation

struct HubAPIError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// Talks to the local agentama hub over its HTTP API.
final class HubClient {
    let base: URL
    private let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase
        return d
    }()
    private let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.timeoutIntervalForRequest = 120 // the event stream sends a keep-alive every 25 s
        c.timeoutIntervalForResource = 60 * 60 * 24 * 7
        return URLSession(configuration: c)
    }()

    init(base: URL) {
        self.base = base
    }

    private func request(_ method: String, _ path: String, body: [String: Any]? = nil, timeout: TimeInterval = 15) async throws -> Data {
        // `--demo` shows made-up tasks: whatever it would change belongs to the real service, so nothing but reads
        // goes out.
        if DemoState.isOn && method != "GET" {
            throw HubAPIError(message: t("演示模式不会改动任何东西。", "Demo mode changes nothing."))
        }
        // Not appendingPathComponent: it would escape the "?" of a query.
        var root = base.absoluteString
        while root.hasSuffix("/") { root.removeLast() }
        guard let url = URL(string: root + "/" + path) else { throw HubAPIError(message: "bad path \(path)") }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "content-type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, resp) = try await session.data(for: req)
        if let http = resp as? HTTPURLResponse, http.statusCode >= 400 {
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw HubAPIError(message: msg ?? "HTTP \(http.statusCode)")
        }
        return data
    }

    private func get<T: Decodable>(_ path: String, as type: T.Type) async throws -> T {
        try decoder.decode(T.self, from: try await request("GET", path))
    }

    func state() async throws -> HubState { try await get("api/state", as: HubState.self) }

    func reply(task: Int, text: String) async throws {
        _ = try await request("POST", "api/tasks/\(task)/reply", body: ["text": text])
    }

    func cancel(task: Int) async throws {
        _ = try await request("POST", "api/tasks/\(task)/cancel")
    }

    /// Archive finished tasks: the given ones, or every finished one.
    func archive(tasks: [Int]? = nil) async throws {
        _ = try await request("POST", "api/tasks/archive", body: tasks.map { ["ids": $0] } ?? [:])
    }

    func unarchive(task: Int) async throws {
        _ = try await request("POST", "api/tasks/\(task)/unarchive")
    }

    /// The language agentama writes to agents in. Returns the apps whose instruction block was rewritten.
    func setLanguage(_ language: String) async throws -> [String] {
        struct R: Decodable { let rewritten: [String] }
        let data = try await request("PUT", "api/settings", body: ["language": language])
        return try decoder.decode(R.self, from: data).rewritten
    }

    func archivedTasks() async throws -> [TaskInfo] { try await get("api/tasks?archived=1", as: TasksResponse.self).tasks }

    // ── setup

    func apps() async throws -> [String: DetectedApp] { try await get("api/setup/apps", as: [String: DetectedApp].self) }

    func codexThreads() async throws -> [CodexThread] {
        struct R: Decodable { let threads: [CodexThread]; let error: String? }
        let r = try await get("api/setup/codex-threads", as: R.self)
        if r.threads.isEmpty, let e = r.error { throw HubAPIError(message: e) }
        return r.threads
    }

    func antigravityConversations() async throws -> [AntigravityConversation] {
        struct R: Decodable { let conversations: [AntigravityConversation]; let error: String? }
        let r = try await get("api/setup/antigravity-conversations", as: R.self)
        if r.conversations.isEmpty, let e = r.error { throw HubAPIError(message: e) }
        return r.conversations
    }

    func onboard() async throws -> [AppSetup] {
        struct R: Decodable { let apps: [AppSetup] }
        return try await get("api/setup/onboard", as: R.self).apps
    }

    /// One click: add the agent, give the app agentama's tools and write its instructions.
    func connectApp(_ app: String) async throws {
        _ = try await request("POST", "api/setup/onboard/\(app)", timeout: 90)
    }

    /// Undo connectApp: removes only what agentama wrote, and the agent.
    func disconnectApp(_ app: String) async throws {
        _ = try await request("DELETE", "api/setup/onboard/\(app)", timeout: 90)
    }

    func addAgent(_ fields: [String: Any]) async throws {
        _ = try await request("POST", "api/agents", body: fields)
    }

    func updateAgent(_ id: String, _ fields: [String: Any]) async throws {
        _ = try await request("PUT", "api/agents/\(id)", body: fields)
    }

    func removeAgent(_ id: String) async throws {
        _ = try await request("DELETE", "api/agents/\(id)")
    }

    func connectGuide(_ id: String) async throws -> ConnectGuide {
        try await get("api/agents/\(id)/connect", as: ConnectGuide.self)
    }

    func sendInstructions(_ id: String) async throws {
        _ = try await request("POST", "api/agents/\(id)/send-instructions")
    }

    func installMcp(_ id: String) async throws -> String {
        let data = try await request("POST", "api/agents/\(id)/install-mcp")
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["done"] as? String ?? ""
    }

    /// Codex only: stop asking before each agentama tool call. Only from its own button.
    func allowTools(_ id: String) async throws -> String {
        let data = try await request("POST", "api/agents/\(id)/allow-tools")
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["done"] as? String ?? ""
    }

    /// Server-sent events, until the connection drops.
    func events() -> AsyncThrowingStream<HubEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    var req = URLRequest(url: base.appendingPathComponent("api/events"))
                    req.timeoutInterval = 120
                    let (bytes, _) = try await session.bytes(for: req)
                    for try await line in bytes.lines {
                        guard line.hasPrefix("data: "), let data = line.dropFirst(6).data(using: .utf8) else { continue }
                        if let ev = try? decoder.decode(HubEvent.self, from: data) { continuation.yield(ev) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

/// Starts `agentama serve` when agentama is not running, and stops it when the app quits.
final class HubProcess {
    private var process: Process?
    let logFile = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/agentama.log")

    /// The command line, in this order: user default `hubCommand`, the build's `AgentamaHubCommand`, `agentama serve`.
    var command: String {
        UserDefaults.standard.string(forKey: "hubCommand")
            ?? Bundle.main.object(forInfoDictionaryKey: "AgentamaHubCommand") as? String
            ?? "agentama serve --no-notify"
    }

    var isRunning: Bool { process?.isRunning ?? false }

    func start() throws {
        if isRunning { return }
        FileManager.default.createFile(atPath: logFile.path, contents: nil)
        let log = try FileHandle(forWritingTo: logFile)
        let p = Process()
        // A login shell, so PATH has node and agentama as in the user's terminal.
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "exec \(command)"]
        p.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        p.standardOutput = log
        p.standardError = log
        try p.run()
        process = p
    }

    func stop() {
        guard let p = process, p.isRunning else { return }
        p.terminate()
        p.waitUntilExit()
    }

    /// The last lines of the hub's log, to explain a failed start.
    func lastLog(lines: Int = 6) -> String {
        guard let text = try? String(contentsOf: logFile, encoding: .utf8) else { return "" }
        return text.split(separator: "\n").suffix(lines).joined(separator: "\n")
    }
}
