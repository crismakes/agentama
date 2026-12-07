import Foundation

/// Chinese when the system prefers Chinese, English otherwise.
let isChinese: Bool = {
    if let forced = UserDefaults.standard.string(forKey: "language") { return forced.hasPrefix("zh") }
    return Locale.preferredLanguages.first?.hasPrefix("zh") ?? false
}()

func t(_ zh: String, _ en: String) -> String { isChinese ? zh : en }

enum Labels {
    static func app(_ id: String) -> String {
        switch id {
        case "claude-code": return "Claude Code"
        case "codex": return "Codex"
        case "antigravity": return "Antigravity"
        case "human": return t("你", "You")
        default: return t("其他", "Other")
        }
    }

    static func status(_ s: String) -> String {
        switch s {
        case "idle": return t("空闲", "idle")
        case "busy": return t("工作中", "working")
        case "listening": return t("等待中", "listening")
        case "away": return t("未在线", "away")
        default: return s
        }
    }

    static func taskStatus(_ s: String) -> String {
        switch s {
        case "queued": return t("排队中", "queued")
        case "working": return t("进行中", "working")
        case "done": return t("已完成", "done")
        case "failed": return t("失败", "failed")
        case "canceled": return t("已取消", "canceled")
        default: return s
        }
    }

    /// A task's status as the human reads it: a task waiting for the human's own answer says so.
    static func status(of task: TaskInfo) -> String {
        task.toAgent == "human" && task.status == "working" ? t("等你回复", "awaiting your answer") : taskStatus(task.status)
    }

    static func name(_ agent: String) -> String { agent == "human" ? t("你", "you") : agent }

    static func ago(_ date: Date) -> String {
        let f = RelativeDateTimeFormatter()
        f.locale = Locale(identifier: isChinese ? "zh_CN" : "en_US")
        f.unitsStyle = .short
        let now = Date()
        if now.timeIntervalSince(date) < 5 { return t("刚刚", "just now") } // also hides clock skew ("in 0 s")
        return f.localizedString(for: date, relativeTo: now)
    }
}
