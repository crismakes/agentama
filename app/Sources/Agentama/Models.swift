import Foundation

/// An agent as the hub sees it (`/api/state` → agents).
struct AgentInfo: Codable, Identifiable, Equatable {
    let id: String
    let driver: String
    let app: String
    let cwd: String?
    let pushes: Bool
    let mcpSeenAt: Double?
    let status: String
    let busySince: Double?
    let attention: String?
    let pending: Bool
    let session: String?

    var isHuman: Bool { driver == "human" }
}

/// A task handed from one agent to another (`/api/state` → tasks).
struct TaskInfo: Codable, Identifiable, Equatable {
    let id: Int
    let parent: Int?
    let batch: String?
    let fromAgent: String
    let fromSession: String?
    let toAgent: String
    let toSession: String?
    let text: String
    let status: String
    let result: String?
    let resultAuto: Bool
    let resultSeen: Bool
    let createdAt: Double
    let deliveredAt: Double?
    let finishedAt: Double?
    var archivedAt: Double? = nil
    /// Where each side works (folder, project, branch), when agentama could tell.
    var fromPlace: Place? = nil
    var toPlace: Place? = nil
    /// A few words naming the matter: the sender's, else the text's first sentence (agentama fills it in).
    var title: String? = nil

    /// What the task is called on the board: its title, else the text's first line.
    var name: String {
        if let title, !title.isEmpty { return title }
        return firstLine(text)
    }

    var isOpen: Bool { status == "queued" || status == "working" }
    var created: Date { Date(timeIntervalSince1970: createdAt / 1000) }
    var finished: Date? { finishedAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
    var isArchived: Bool { archivedAt != nil }
}

struct TasksResponse: Codable { let tasks: [TaskInfo] }

/// A folder an agent works in, and the git project and branch it belongs to.
struct Place: Codable, Equatable {
    let folder: String
    let project: String
    let branch: String?

    /// "seven · agent_auto_screenshot"; the branch is left out when it is the usual main one.
    var label: String {
        guard let branch, !["main", "master"].contains(branch) else { return project }
        return "\(project) · \(branch)"
    }
}

struct HubState: Codable {
    var agents: [AgentInfo]
    var tasks: [TaskInfo]
    var hubUrl: String?
    var configPath: String?
    /// The language agentama writes to agents in: "en" or "zh".
    var language: String?

    static let empty = HubState(agents: [], tasks: [], hubUrl: nil, configPath: nil, language: nil)
}

/// One server-sent event from `/api/events`. `agent` is an object for agent updates and an id elsewhere.
struct HubEvent: Decodable {
    let type: String
    let task: TaskInfo?
    let agentInfo: AgentInfo?
    let agentId: String?
    let error: String?
    let minutes: Double?

    enum CodingKeys: String, CodingKey { case type, task, agent, error, minutes }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        task = try? c.decodeIfPresent(TaskInfo.self, forKey: .task)
        agentInfo = try? c.decodeIfPresent(AgentInfo.self, forKey: .agent)
        agentId = agentInfo?.id ?? (try? c.decodeIfPresent(String.self, forKey: .agent))
        error = try? c.decodeIfPresent(String.self, forKey: .error)
        minutes = try? c.decodeIfPresent(Double.self, forKey: .minutes)
    }
}

/// `/api/agents/:id/connect`: how to plug an agent's app into agentama.
struct ConnectGuide: Codable {
    struct Mcp: Codable {
        let kind: String
        let command: String?
        let `where`: String?
        let file: String?
        let json: String?
        let verified: Bool?
        let installable: Bool?
        let stdio: String?
    }
    struct Instructions: Codable {
        let how: String
        let file: String?
        let cwd: String?
        let text: String
    }
    let agent: String
    let app: String
    let driver: String
    let mcpUrl: String
    let mcp: Mcp
    let instructions: Instructions
}

/// One app agentama can set up by itself (GET /api/setup/onboard).
struct AppSetup: Codable, Identifiable, Equatable {
    let app: String
    let installed: Bool
    let running: Bool?
    let agent: String?
    let mcp: Bool
    let instructions: Bool
    let connected: Bool
    /// The app has called agentama's tools at least once.
    let live: Bool
    let todo: [String]
    var id: String { app }
}

struct DetectedApp: Codable {
    let installed: Bool
    let running: Bool?
    let cli: String?
}

struct CodexThread: Codable, Identifiable {
    let id: String
    let title: String
    let cwd: String?
    let updatedAt: Double?
    let desktop: Bool
}

struct AntigravityConversation: Codable, Identifiable {
    let id: String
    let title: String
    let workspace: String?
    let updatedAt: Double?
    let status: String?
}
