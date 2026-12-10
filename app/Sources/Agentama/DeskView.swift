import AppKit
import MetalUI
import SwiftUI

/// Height of the hidden title bar: the window's traffic lights sit in it, and it drags the window.
let titleStrip: CGFloat = 30

/// The two places of the board window. The island's menu moves between them.
enum DeskPlace: Equatable { case desk, archive }

/// The board window as a MetalUI place: the desk.
///
/// The island on top is the one object that says how things stand (and is "you": tasks you send and questions
/// for you run to it). The agents stand on the desk as devices, each with a glass screen saying what it does;
/// the tasks they hand each other run between them as connectors, a current while the work is out. Below, three
/// pinned lenses (live queries, not drop targets) list the tasks: waiting for you, in progress, finished. A row
/// opens in place into its detail plate (one shape) and folds back with Esc. Archived tasks are another place.
struct BoardWindow: View {
    @EnvironmentObject var model: AppModel
    @Namespace private var shapes
    @MetalMotionPreference private var reduceMotion
    @State private var place: DeskPlace = .desk
    @State private var menuOpen = false
    /// The keyboard cursor in the lenses; the opened task is `model.selectedTask`.
    @State private var cursor: Int?
    @FocusState private var keys: Bool

    var body: some View {
        GeometryReader { geo in
            ZStack {
                PageBackground()
                VStack(spacing: MetalSpace.s12) {
                    Color.clear.frame(height: 50) // the island's row; the island floats over it
                    if case .failed(let msg) = model.connection {
                        FailedView(message: msg)
                    } else if place == .archive {
                        keyed(ArchivePlace(cursor: $cursor, shapes: shapes, open: open))
                    } else {
                        if model.agents.isEmpty, model.connection == .connecting {
                            Waiting(text: t("正在连接 agentama…", "Connecting to agentama…")).frame(maxWidth: .infinity).frame(height: deskHeight(geo.size))
                        } else if model.agents.isEmpty {
                            NoAgents().frame(height: deskHeight(geo.size))
                        } else {
                            AgentDesk(agents: model.agents, open: open).frame(height: deskHeight(geo.size))
                        }
                        keyed(lenses)
                    }
                }
                .padding(.horizontal, MetalSpace.s16)
                .padding(.bottom, MetalSpace.s16)
                .overlay(alignment: .top) {
                    DeskIsland(place: $place, open: $menuOpen)
                        .deskAnchor("you")
                        .padding(.top, MetalSpace.s12)
                }
                .backgroundPreferenceValue(DeskAnchors.self) { anchors in
                    if place == .desk { DeskLinks(anchors: anchors, islandOpen: menuOpen, open: open) }
                }
                .ignoresSafeArea(.container, edges: .top) // the island's row is the title bar

                if let id = model.selectedTask, let task = model.task(id) {
                    detail(task, in: geo.size)
                }
            }
        }
        .frame(minWidth: 960, minHeight: 700)
        .errorDialog($model.lastError)
        .background { escape }
        .onAppear {
            Task { await model.refresh() }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { keys = true }
        }
        .onChange(of: model.selectedTask, initial: true) { _, id in
            // A task opened from the panel, a notification or `--task`: go to the place that holds it.
            if let id, let task = model.task(id) { place = task.isArchived ? .archive : .desk; cursor = id }
        }
        .onChange(of: place) { keys = true }
    }

    private func deskHeight(_ size: CGSize) -> CGFloat { min(380, max(330, size.height * 0.44)) }

    // ── the three lenses

    private var lenses: some View {
        let cols = columns
        return HStack(alignment: .top, spacing: MetalSpace.s12) {
            TaskLens(t("等你处理", "Needs you"), rule: t("回复了它才继续", "answer and it goes on"),
                     count: cols[0].count + model.waitingApps.count,
                     empty: t("agent 问你问题、或者等你批准时，会出现在这里。", "Questions for you and approvals show up here."),
                     isEmpty: cols[0].isEmpty && model.waitingApps.isEmpty) {
                ForEach(model.waitingApps) { a in WaitingLine(agent: a) }
                lines(cols[0])
            }
            TaskLens(t("进行中", "In progress"), rule: t("交出去还没回来", "handed out, not back yet"),
                     count: cols[1].count,
                     empty: t("在任一 agent 的对话里说「用 tama 发给 codex …」，任务就会出现在这里。",
                              "Tell any agent \"use tama to send … to codex\" and the task shows up here."),
                     isEmpty: cols[1].isEmpty) {
                lines(cols[1])
            }
            TaskLens(t("已完成", "Finished"), rule: t("归档后移到已归档", "archive to put away"),
                     count: cols[2].count,
                     empty: t("完成的任务和它们的回复会留在这里。", "Finished tasks and their answers stay here."),
                     isEmpty: cols[2].isEmpty) {
                lines(cols[2])
            }
        }
    }

    /// Keys, like Mail: arrows move the cursor, ↩ opens, ⌫ archives a finished task. Only the lists take focus
    /// (MetalUI keys draw their ring when the nearest focusable view around them has it), and they leave every key
    /// alone while a task is open over them.
    private func keyed<V: View>(_ list: V) -> some View {
        list
            .focusable()
            .focused($keys)
            .focusEffectDisabled()
            .onKeyPress(.upArrow) { move(0, -1) }
            .onKeyPress(.downArrow) { move(0, 1) }
            .onKeyPress(.leftArrow) { move(-1, 0) }
            .onKeyPress(.rightArrow) { move(1, 0) }
            .onKeyPress(.return) {
                guard model.selectedTask == nil, let cursor, columns.joined().contains(where: { $0.id == cursor })
                else { return .ignored }
                open(cursor)
                return .handled
            }
            .onKeyPress(keys: [.delete, .deleteForward]) { _ in archiveAtCursor() }
    }

    /// Archives the finished task under the cursor; the cursor goes to the row that takes its place.
    private func archiveAtCursor() -> KeyPress.Result {
        guard model.selectedTask == nil, place == .desk, let cursor, let task = model.task(cursor), !task.isOpen, !task.isArchived
        else { return .ignored }
        let col = columns.first { col in col.contains { $0.id == cursor } } ?? []
        let rest = col.filter { $0.id != cursor }
        let i = col.firstIndex { $0.id == cursor } ?? 0
        self.cursor = rest.isEmpty ? nil : rest[min(i, rest.count - 1)].id
        model.archive([cursor])
        return .handled
    }

    /// What the arrow keys walk: needs you, in progress, finished; in the archive, its one list.
    private var columns: [[TaskInfo]] {
        if place == .archive { return [ArchivePlace.order(model.archived)] }
        let live = model.state.tasks.filter { !$0.isArchived }
        return [
            live.filter { $0.toAgent == "human" && $0.status == "working" }.sorted { $0.id > $1.id },
            live.filter { $0.isOpen && $0.toAgent != "human" }.sorted { $0.id > $1.id },
            live.filter { !$0.isOpen }.sorted { ($0.finishedAt ?? 0) > ($1.finishedAt ?? 0) },
        ]
    }

    @ViewBuilder private func lines(_ tasks: [TaskInfo]) -> some View {
        ForEach(tasks) { task in
            TaskLine(task: task, selected: cursor == task.id, opened: model.selectedTask == task.id, shapes: shapes) {
                cursor = task.id
                keys = true
                open(task.id)
            }
            .contextMenu {
                if !task.isOpen { Button(t("归档", "Archive")) { model.archive([task.id]) } }
            }
        }
    }

    private func move(_ dx: Int, _ dy: Int) -> KeyPress.Result {
        guard model.selectedTask == nil else { return .ignored }
        let cols = columns
        guard cols.contains(where: { !$0.isEmpty }) else { return .ignored }
        var c = cols.firstIndex { col in col.contains { $0.id == cursor } } ?? cols.firstIndex { !$0.isEmpty }!
        var i = cols[c].firstIndex { $0.id == cursor } ?? -1
        if dx != 0 {
            var next = c + dx
            while next >= 0 && next < cols.count && cols[next].isEmpty { next += dx }
            guard next >= 0 && next < cols.count else { return .handled }
            c = next
            i = min(max(i, 0), cols[c].count - 1)
        } else {
            i = min(max(i + dy, 0), cols[c].count - 1)
        }
        cursor = cols[c][i].id
        return .handled
    }

    // ── one task, opened in place

    private func open(_ id: Int) {
        withMetalMorph(.open, reduceMotion: reduceMotion) { model.selectedTask = id }
    }

    private func close() {
        withMetalMorph(.close, reduceMotion: reduceMotion) { model.selectedTask = nil }
        keys = true
    }

    private func detail(_ task: TaskInfo, in size: CGSize) -> some View {
        ZStack {
            Color.black.opacity(0.18)
                .ignoresSafeArea()
                .onTapGesture { close() }
                .transition(.opacity)
            TaskDetailView(task: task, close: close)
                .id(task.id)
                .transition(.metalMorphContents(from: .top, reduceMotion: reduceMotion))
                .frame(width: min(760, size.width - 96))
                .background {
                    MetalSurface(.panel, radius: .card) { Color.clear }
                        .matchedGeometryEffect(id: task.id, in: shapes)
                }
                .frame(maxHeight: size.height - 72)
        }
    }

    /// Esc folds the opened task back into its row, or leaves the archive.
    @ViewBuilder private var escape: some View {
        if model.selectedTask != nil || place == .archive {
            Button("") {
                if model.selectedTask != nil { close() } else { place = .desk }
            }
            .keyboardShortcut(.cancelAction)
            .opacity(0)
            .accessibilityHidden(true)
        }
    }
}

// ───────────────────────── the island

/// The one object at the top of the place: its name, one fact, a lamp, and the menu with the place's choices.
private struct DeskIsland: View {
    @EnvironmentObject var model: AppModel
    @Binding var place: DeskPlace
    @Binding var open: Bool

    var body: some View {
        MetalIsland(place == .archive ? t("已归档", "Archived") : "agentama",
                    detail: detail, tone: tone.0, toneLabel: tone.1, open: $open) {
            VStack(alignment: .leading, spacing: MetalSpace.s2) {
                choice(t("工作台", "Desk"), icon: .board, current: place == .desk, count: nil) { place = .desk }
                choice(t("已归档", "Archived"), icon: .save, current: place == .archive, count: model.archived.count) { place = .archive }
                MetalRule(.horizontal).padding(.vertical, MetalSpace.s6)
                MetalButton(t("归档已完成", "Archive Finished"), icon: .tidy, cap: .strip) {
                    open = false
                    model.archive()
                }
                .disabled(model.finished.isEmpty)
                MetalButton(t("设置…", "Settings…"), icon: .settings, cap: .strip) {
                    open = false
                    model.openWindow?("settings")
                }
            }
        }
    }

    private func choice(_ title: String, icon: MetalIconName, current: Bool, count: Int?, go: @escaping () -> Void) -> some View {
        Button {
            go()
            open = false
        } label: {
            MetalRow(.option, active: current) {
                MetalIcon(icon, size: 16).ink(current ? .primary : .secondary)
            } text: {
                Text(title).metalType(MetalType.ui).ink(.primary)
            } trail: {
                if let count, count > 0 { Text("\(count)").metalType(MetalType.readout).ink(.tertiary) }
            }
        }
        .buttonStyle(.plain)
    }

    private var detail: String {
        if case .failed = model.connection { return t("离线", "Offline") }
        if model.connection == .connecting && model.agents.isEmpty { return t("连接中", "Connecting") }
        if place == .archive { return t("\(model.archived.count) 件", "\(model.archived.count) tasks") }
        let busy = model.queued.count + model.working.count
        let parts = [busy > 0 ? t("\(busy) 在做", "\(busy) working") : nil,
                     model.needsYou > 0 ? t("\(model.needsYou) 等你", "\(model.needsYou) need you") : nil].compactMap { $0 }
        return parts.isEmpty ? t("\(model.agents.count) 个 agent 空闲", "\(model.agents.count) agents idle") : parts.joined(separator: " · ")
    }

    private var tone: (MetalIsland.Tone, String) {
        switch model.connection {
        case .failed: return (.offline, t("离线", "offline"))
        case .connecting: return (.quiet, t("连接中", "connecting"))
        case .connected: return model.anyBusy ? (.working, t("在做", "working")) : (.live, t("在线", "ready"))
        }
    }
}

// ───────────────────────── the agents as devices

private let deviceSize = CGSize(width: 236, height: 158)

/// The agents placed in a zigzag, alternately high and low: a line between any two of them passes between the
/// ones in the other row. Three make a triangle with one below, so the island's lines run between the two above.
private struct AgentDesk: View {
    let agents: [AgentInfo]
    let open: (Int) -> Void

    var body: some View {
        GeometryReader { geo in
            let points = Self.layout(agents.count, in: geo.size)
            ForEach(Array(agents.enumerated()), id: \.element.id) { i, a in
                AgentDevice(agent: a, open: open)
                    .frame(width: deviceSize.width, height: deviceSize.height)
                    .deskAnchor(a.id)
                    .position(points[i])
            }
        }
    }

    static func layout(_ n: Int, in size: CGSize) -> [CGPoint] {
        let mid = CGPoint(x: size.width / 2, y: size.height / 2)
        guard n > 1 else { return [mid] }
        let spread = min(size.width - deviceSize.width - 16, CGFloat(n - 1) * 360)
        let high = deviceSize.height / 2, low = size.height - deviceSize.height / 2
        return (0..<n).map { i in
            let x = mid.x - spread / 2 + spread * CGFloat(i) / CGFloat(n - 1)
            return CGPoint(x: x, y: n == 2 ? mid.y : (i.isMultiple(of: 2) ? high : low))
        }
    }
}

/// An agent as a device: its app and name, and a glass screen that says what it does now.
private struct AgentDevice: View {
    @EnvironmentObject var model: AppModel
    let agent: AgentInfo
    let open: (Int) -> Void

    var body: some View {
        let lamp = AgentLamp(agent)
        let now = current
        MetalSurface(.raise, radius: .card) {
            VStack(alignment: .leading, spacing: MetalSpace.s8) {
                HStack(spacing: MetalSpace.s8) {
                    AppIcon(app: agent.app, size: 26)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(agent.id).metalType(MetalType.title).ink(.primary).lineLimit(1)
                        Text(Labels.app(agent.app)).metalType(MetalType.meta).ink(.tertiary).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    MetalIconButton(t("打开对话", "Open conversation"), icon: .external) {
                        model.openConversation(agent: agent.id, session: now?.toSession)
                    }
                    .help(t("在 \(Labels.app(agent.app)) 里打开它的对话", "Open its conversation in \(Labels.app(agent.app))"))
                }
                Button(action: press) {
                    MetalImageFace(size: CGSize(width: deviceSize.width - 24, height: 80)) {
                        VStack(alignment: .leading, spacing: MetalSpace.s4) {
                            HStack(spacing: MetalSpace.s6) {
                                lamp.led
                                Text(words(lamp)).metalType(MetalType.label).ink(.secondary)
                            }
                            Text(line).metalType(MetalType.meta).ink(.primary).lineLimit(2)
                        }
                        .padding(MetalSpace.s12)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(agent.id): \(words(lamp)). \(line)")
            }
            .padding(MetalSpace.s12)
        }
    }

    /// The task it works on now (the newest, when several).
    private var current: TaskInfo? {
        model.state.tasks.filter { $0.toAgent == agent.id && $0.status == "working" }.max { $0.id < $1.id }
    }

    private var last: TaskInfo? {
        model.state.tasks.filter { $0.toAgent == agent.id && !$0.isOpen }.max { ($0.finishedAt ?? 0) < ($1.finishedAt ?? 0) }
    }

    private func words(_ lamp: AgentLamp) -> String {
        if agent.attention == nil, agent.status == "busy", let now = current { return t("在做 #\(now.id)", "Working on #\(now.id)") }
        return lamp.words
    }

    private var line: String {
        if let need = agent.attention { return need }
        if agent.status == "busy", let now = current { return firstLine(now.text) }
        if let last { return t("上一件 #\(last.id) · ", "Last #\(last.id) · ") + Labels.ago(last.finished ?? last.created) }
        return t("还没接过任务", "No tasks yet")
    }

    private func press() {
        if agent.attention != nil { model.openConversation(agent: agent.id, session: nil) }
        else if let now = current { open(now.id) }
        else if let last { open(last.id) }
    }
}

private struct NoAgents: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        MetalEmptyState(t("还没有接入 agent", "No agents connected"),
                        description: t("在设置里一键接入 Claude Code、Codex 或 Antigravity，它们就会出现在这张工作台上。",
                                       "Connect Claude Code, Codex or Antigravity in Settings and they appear on this desk."),
                        icon: .group) {
            MetalButton(t("接入应用", "Connect Apps"), icon: .plus) { model.openWindow?("settings") }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// ───────────────────────── tasks running between them

private struct DeskAnchors: PreferenceKey {
    static let defaultValue: [String: Anchor<CGRect>] = [:]
    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue()) { $1 }
    }
}

private extension View {
    func deskAnchor(_ id: String) -> some View { anchorPreference(key: DeskAnchors.self, value: .bounds) { [id: $0] } }
}

/// The open tasks between two ends ("you" is the island), one connector per direction.
private struct DeskLink: Identifiable {
    let from: String
    let to: String
    var tasks: [TaskInfo]
    var id: String { from + ">" + to }
    var newest: TaskInfo { tasks.max { $0.id < $1.id }! }
    /// A question for you: it waits, nothing flows.
    var asking: Bool { to == "you" }
    var flowing: Bool { !asking && tasks.contains { $0.status == "working" } }
}

private struct DeskLinks: View {
    @EnvironmentObject var model: AppModel
    let anchors: [String: Anchor<CGRect>]
    /// While the island's menu is open it grows; its lines keep the end they had before.
    let islandOpen: Bool
    let open: (Int) -> Void
    @State private var island: CGRect?

    var body: some View {
        GeometryReader { proxy in
            let live = anchors["you"].map { proxy[$0] }
            let all = links
            let pairs = Set(all.map(\.id))
            ZStack {
                ForEach(all) { link in
                    if let ra = rect(link.from, proxy, live), let rb = rect(link.to, proxy, live) {
                        // Both ways at once: each line moves a little to its own side, so neither hides the other.
                        let side: CGFloat = pairs.contains(link.to + ">" + link.from) ? 15 : 0
                        let (a, b) = Self.ends(ra, rb, side: side)
                        // Current while the work is out (the one look that moves: beads run from the sender to
                        // the one working), elastic otherwise. Blue is MetalUI's link ink; a question for you is
                        // amber, the lamp's "asking". A current is drawn a little wider so its beads read at a glance.
                        let ink = link.asking ? Tint.orange : link.flowing ? Tint.blue : Color.secondary
                        MetalConnector(from: .init(a, attached: true), to: .init(b, attached: true),
                                       look: link.flowing ? .current : .elastic,
                                       ink: ink, width: link.flowing ? 3 : 2,
                                       onPress: { open(link.newest.id) })
                        // The label sits a third of the way from the sender, not in the middle: lines that cross
                        // in the middle (the desk is symmetric) would put their labels on top of each other.
                        LinkLabel(text: label(link)) { open(link.newest.id) }
                            .position(x: a.x + (b.x - a.x) * 0.34, y: a.y + (b.y - a.y) * 0.34)
                    }
                }
            }
            .onChange(of: live, initial: true) { _, r in if !islandOpen { island = r } }
        }
    }

    private func rect(_ id: String, _ proxy: GeometryProxy, _ live: CGRect?) -> CGRect? {
        if id == "you" { return islandOpen ? (island ?? live) : live }
        return anchors[id].map { proxy[$0] }
    }

    /// The two ends of a line between two rectangles, moved `side` points to the line's left.
    static func ends(_ ra: CGRect, _ rb: CGRect, side: CGFloat) -> (CGPoint, CGPoint) {
        var a = edge(of: ra, toward: rb), b = edge(of: rb, toward: ra)
        let dx = b.x - a.x, dy = b.y - a.y, length = (dx * dx + dy * dy).squareRoot()
        if side != 0, length > 0 {
            let nx = -dy / length * side, ny = dx / length * side
            a = CGPoint(x: a.x + nx, y: a.y + ny)
            b = CGPoint(x: b.x + nx, y: b.y + ny)
        }
        return (a, b)
    }

    private var links: [DeskLink] {
        let present = Set(model.agents.map(\.id))
        var byPair: [String: DeskLink] = [:]
        var order: [String] = []
        for task in model.state.tasks where task.isOpen {
            let from = task.fromAgent == "human" ? "you" : task.fromAgent
            let to = task.toAgent == "human" ? "you" : task.toAgent
            guard from != to, from == "you" || present.contains(from), to == "you" || present.contains(to) else { continue }
            let key = from + ">" + to
            if byPair[key] == nil { order.append(key); byPair[key] = DeskLink(from: from, to: to, tasks: []) }
            byPair[key]?.tasks.append(task)
        }
        return order.compactMap { byPair[$0] }
    }

    private func label(_ link: DeskLink) -> String {
        "#\(link.newest.id)" + (link.tasks.count > 1 ? " +\(link.tasks.count - 1)" : "")
    }

    /// Where the line from a rectangle's centre toward another leaves its edge, a little outside it.
    static func edge(of r: CGRect, toward other: CGRect) -> CGPoint {
        let c = CGPoint(x: r.midX, y: r.midY)
        let dx = other.midX - c.x, dy = other.midY - c.y
        guard dx != 0 || dy != 0 else { return c }
        let sx = dx == 0 ? CGFloat.infinity : (r.width / 2) / abs(dx)
        let sy = dy == 0 ? CGFloat.infinity : (r.height / 2) / abs(dy)
        let s = min(sx, sy)
        let length = (dx * dx + dy * dy).squareRoot()
        let gap: CGFloat = 6
        return CGPoint(x: c.x + dx * s + dx / length * gap, y: c.y + dy * s + dy / length * gap)
    }
}

/// A connector's label, drawn as MetalUI draws it (its recipe), so it can sit anywhere along the line.
private struct LinkLabel: View {
    let text: String
    let action: () -> Void

    var body: some View {
        let recipe = MetalRecipes.connector
        Button(action: action) {
            Text(text)
                .font(.system(size: recipe.points("label.font-size")))
                .padding(.horizontal, recipe.points("label.pad-x"))
                .padding(.vertical, recipe.points("label.pad-y"))
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: recipe.points("label.radius")))
        }
        .buttonStyle(.plain)
        .fixedSize()
    }
}

// ───────────────────────── the lenses and their rows

/// A pinned lens: a live query kept on the desk as a frosted plate of rows. It holds nothing; its rows are the
/// tasks themselves.
private struct TaskLens<Rows: View>: View {
    let name: String
    let rule: String
    let count: Int
    let empty: String
    let isEmpty: Bool
    let rows: Rows

    init(_ name: String, rule: String, count: Int, empty: String, isEmpty: Bool, @ViewBuilder rows: () -> Rows) {
        self.name = name; self.rule = rule; self.count = count; self.empty = empty; self.isEmpty = isEmpty
        self.rows = rows()
    }

    var body: some View {
        MetalRegionView(name: name, rule: rule, count: count, lens: true) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: MetalSpace.s2) { rows }
            }
            .scrollIndicators(.automatic)
            .overlay {
                if isEmpty {
                    Text(empty).metalType(MetalType.body).ink(.tertiary)
                        .multilineTextAlignment(.center)
                        .padding(MetalSpace.s20)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// A task as a row of a lens: lamp, the first line, and where it runs. Opening it grows the row into its detail.
struct TaskLine: View {
    let task: TaskInfo
    var selected = false
    var opened = false
    var shapes: Namespace.ID? = nil
    let press: () -> Void

    var body: some View {
        Button(action: press) {
            MetalRow(.list, selected: selected, opened: opened) {
                TaskLook(task).led.frame(height: 18)
            } text: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(firstLine(task.text)).metalType(MetalType.ui).ink(.primary).lineLimit(2)
                    HStack(spacing: MetalSpace.s4) {
                        Text(Labels.status(of: task)).lineLimit(1).fixedSize()
                        Text("·")
                        Text("#\(task.id)").metalType(MetalType.readout)
                        Text("\(Labels.name(task.fromAgent)) → \(Labels.name(task.toAgent))").lineLimit(1)
                        Spacer(minLength: MetalSpace.s4)
                        Text(Labels.ago(task.finished ?? task.created)).lineLimit(1).fixedSize()
                    }
                    .metalType(MetalType.meta).ink(.tertiary)
                }
            } trail: {
                EmptyView()
            }
            .background {
                if let shapes, !opened { Color.clear.matchedGeometryEffect(id: task.id, in: shapes) }
            }
        }
        .buttonStyle(.plain)
        .id(task.id)
        .help((task.toPlace ?? task.fromPlace).map { $0.label + "\n" + $0.folder } ?? "")
    }
}

/// An app waiting for you (a tool approval): the row opens its conversation, where the approval is.
private struct WaitingLine: View {
    @EnvironmentObject var model: AppModel
    let agent: AgentInfo

    var body: some View {
        Button { model.openConversation(agent: agent.id, session: nil) } label: {
            MetalRow(.list) {
                AgentLamp(agent).led.frame(height: 18)
            } text: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(agent.attention ?? "").metalType(MetalType.ui).ink(.primary).lineLimit(2)
                    Text(t("\(agent.id) 在 \(Labels.app(agent.app)) 里等你批准", "\(agent.id) waits for your approval in \(Labels.app(agent.app))"))
                        .metalType(MetalType.meta).ink(.tertiary)
                }
            } trail: {
                MetalIcon(.external, size: 14).ink(.tertiary)
            }
        }
        .buttonStyle(.plain)
    }
}

// ───────────────────────── the archive

/// Archived tasks: put away, still there (agents can look them up by id). One lens over the whole place.
private struct ArchivePlace: View {
    static func order(_ tasks: [TaskInfo]) -> [TaskInfo] { tasks.sorted { ($0.archivedAt ?? 0) > ($1.archivedAt ?? 0) } }

    @EnvironmentObject var model: AppModel
    @Binding var cursor: Int?
    let shapes: Namespace.ID
    let open: (Int) -> Void

    var body: some View {
        let tasks = Self.order(model.archived)
        TaskLens(t("已归档", "Archived"), rule: t("恢复后回到工作台", "unarchive to bring one back"),
                 count: tasks.count,
                 empty: t("归档的任务会留在这里，agent 仍然能按编号查到它们。", "Archived tasks stay here; agents can still look them up by id."),
                 isEmpty: tasks.isEmpty) {
            ForEach(tasks) { task in
                TaskLine(task: task, selected: cursor == task.id, opened: model.selectedTask == task.id, shapes: shapes) {
                    cursor = task.id
                    open(task.id)
                }
                .contextMenu { Button(t("恢复", "Unarchive")) { model.unarchive(task.id) } }
            }
        }
    }
}
