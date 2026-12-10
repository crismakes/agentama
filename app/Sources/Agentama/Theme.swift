import AppKit
import MetalUI
import SwiftUI

// The app's look is MetalUI ("Soft Hardware", https://metalui.dev). Its colorway follows the Mac:
// bone in light mode, graphite in dark mode (MetalUI's default when no colorway is forced).
// These are the few pieces MetalUI's SwiftUI port does not have yet (a one-line field, a group of
// arbitrary rows, a code box), built from its own parts: wells, surfaces, labels, rules and tokens.

/// How strong a text's ink is, from the colorway's tokens.
enum Ink { case primary, secondary, tertiary, engrave }

extension MetalColorwayTokens {
    func ink(_ level: Ink) -> Color {
        switch level {
        case .primary: return ink.color
        case .secondary: return ink2.color
        case .tertiary: return ink3.color
        case .engrave: return engrave.color
        }
    }
}

private struct InkModifier: ViewModifier {
    let level: Ink
    @Environment(\.metalColorway) private var colorway
    func body(content: Content) -> some View { content.foregroundStyle(colorway.tokens.ink(level)) }
}

extension View {
    /// Text in one of MetalUI's type roles, with its tracking.
    func metalType(_ role: MetalTypeRole) -> some View { font(.metal(role)).tracking(role.trackingPoints) }
    func ink(_ level: Ink) -> some View { modifier(InkModifier(level: level)) }
}

/// The page the plates sit on, edge to edge (also under the hidden title bar).
struct PageBackground: View {
    @Environment(\.metalColorway) private var colorway
    var body: some View {
        (colorway == .graphite ? MetalShared.pageDark : MetalShared.page).color.ignoresSafeArea()
    }
}

/// Status colors from MetalUI's shared palette.
enum Tint {
    static let orange = MetalShared.orange.color
    static let blue = MetalShared.blue.color
    static let green = MetalShared.greenDeep.color
    static let red = MetalShared.red.color
}

/// A titled group of rows on a raised plate, like MetalSettings' sections but with any rows
/// (an app's icon, two buttons). Put `GroupRule()` between rows.
struct MetalGroup<Content: View, Footer: View>: View {
    let title: String?
    let content: Content
    let footer: Footer

    init(_ title: String? = nil, @ViewBuilder content: () -> Content, @ViewBuilder footer: () -> Footer = { EmptyView() }) {
        self.title = title
        self.content = content()
        self.footer = footer()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: MetalSettingsMetrics.headingGap) {
            if let title {
                MetalLabel(title, style: .engraved).padding(.horizontal, MetalSettingsMetrics.headingPadX)
            }
            MetalSurface(.raiseLite, radius: .card) {
                VStack(spacing: 0) { content }
            }
            if Footer.self != EmptyView.self {
                footer
                    .metalType(MetalType.meta).ink(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, MetalSettingsMetrics.headingPadX)
                    .padding(.top, MetalSpace.s2)
            }
        }
    }
}

struct GroupRule: View {
    var body: some View { MetalRule(.horizontal).padding(.horizontal, MetalSettingsMetrics.rowPadX) }
}

/// One row of a group: an optional lead (an icon), a name and detail, and trailing controls.
struct GroupRow<Lead: View, Control: View>: View {
    let name: String
    let detail: String?
    let lead: Lead
    let control: Control

    init(_ name: String, detail: String? = nil, @ViewBuilder lead: () -> Lead = { EmptyView() }, @ViewBuilder control: () -> Control) {
        self.name = name
        self.detail = detail
        self.lead = lead()
        self.control = control()
    }

    var body: some View {
        HStack(spacing: MetalSpace.s12) {
            lead
            VStack(alignment: .leading, spacing: MetalSettingsMetrics.detailGap) {
                MetalLabel(name, style: .name)
                if let detail, !detail.isEmpty { MetalLabel(detail, style: .detail) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            control.fixedSize()
        }
        .padding(.horizontal, MetalSettingsMetrics.rowPadX)
        .padding(.vertical, MetalSettingsMetrics.rowPadY)
        .frame(minHeight: MetalSettingsMetrics.rowMin)
    }
}

/// A one-line text field sunk in a field well.
struct MetalTextField: View {
    let placeholder: String
    @Binding var text: String
    var mono = false
    @Environment(\.metalColorway) private var colorway

    var body: some View {
        MetalWell(.field) {
            TextField("", text: $text, prompt: Text(placeholder).foregroundColor(colorway.tokens.ink3.color))
                .textFieldStyle(.plain)
                .font(.metal(mono ? MetalType.readout : MetalType.ui))
                .foregroundStyle(colorway.tokens.ink.color)
                .tint(MetalShared.greenDeep.color)
                .padding(.horizontal, MetalSpace.s12)
                .frame(height: 32)
        }
    }
}

/// Several lines of text sunk in a field well.
struct MetalTextBox: View {
    @Binding var text: String
    var minHeight: CGFloat = 90
    @Environment(\.metalColorway) private var colorway

    var body: some View {
        MetalWell(.field) {
            TextEditor(text: $text)
                .scrollContentBackground(.hidden)
                .font(.metal(MetalType.body))
                .foregroundStyle(colorway.tokens.ink.color)
                .tint(MetalShared.greenDeep.color)
                .padding(MetalSpace.s8)
                .frame(minHeight: minHeight)
        }
    }
}

/// A command or snippet to copy: mono text in a well, with a copy key.
struct CodeBox: View {
    let text: String
    @State private var copied = false

    var body: some View {
        MetalWell(.field) {
            HStack(alignment: .top, spacing: MetalSpace.s8) {
                Text(text).metalType(MetalType.code).ink(.primary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                MetalIconButton(copied ? t("已复制", "Copied") : t("复制", "Copy"), icon: copied ? .check : .copy, variant: .mini) {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                    copied = true
                }
                .help(copied ? t("已复制", "Copied") : t("复制", "Copy"))
            }
            .padding(MetalSpace.s12)
        }
    }
}

/// A small spinner with words beside it.
struct Waiting: View {
    let text: String
    var body: some View {
        HStack(spacing: MetalSpace.s8) {
            MetalSpinner(size: .small, label: text, showDelay: 0)
            Text(text).metalType(MetalType.ui).ink(.secondary)
        }
    }
}

// ───────────────────────── status

/// An agent's lamp, after MetalUI's LED table: red (blinking twice) when its app waits for your approval, amber
/// breathing while it works, green when ready, off otherwise.
struct AgentLamp {
    let kind: MetalLEDKind
    let gesture: MetalLampGesture?
    /// The lamp's meaning in words: a lamp is never alone (MetalUI LED rule).
    let words: String

    /// MetalUI's lamp table: green on, amber in progress, red stopped and needing you, off idle.
    init(_ a: AgentInfo) {
        if a.attention != nil { (kind, gesture, words) = (.failed, .blink2, t("等你处理", "Needs you")) }
        else {
            switch a.status {
            case "busy": (kind, gesture, words) = (.waiting, .breathe, t("在做", "Working"))
            case "idle", "listening": (kind, gesture, words) = (.live, .steady, t("在线", "Ready"))
            default: (kind, gesture, words) = (.off, .steady, Labels.status(a.status))
            }
        }
    }

    var led: some View { MetalLED(kind, size: .small, gesture: gesture ?? .steady) }
}

/// How a task's status looks: a glyph and a tint for rows, a lamp for its badge.
struct TaskLook {
    let icon: MetalIconName
    let tint: Color?
    let lamp: MetalLEDKind
    let gesture: MetalLampGesture?

    /// Lamps follow MetalUI's table: amber breathes while a task is out and holds steady while it asks you, red
    /// when it failed, green once it is done, off while queued or canceled.
    init(_ task: TaskInfo) {
        switch task.status {
        case "queued": (icon, tint, lamp, gesture) = (.clock, nil, .off, nil)
        case "working" where task.toAgent == "human": (icon, tint, lamp, gesture) = (.bell, Tint.orange, .waiting, .steady)
        case "working": (icon, tint, lamp, gesture) = (.synced, Tint.orange, .waiting, .breathe)
        case "done": (icon, tint, lamp, gesture) = (.check, Tint.green, .live, nil)
        case "failed": (icon, tint, lamp, gesture) = (.warning, Tint.red, .failed, nil)
        default: (icon, tint, lamp, gesture) = (.close, nil, .off, nil)
        }
    }

    var led: some View { MetalLED(lamp, size: .small, gesture: gesture ?? .steady) }

    /// The row glyph, tinted (or in quiet ink when the status has no color).
    var glyph: some View { TaskGlyph(look: self) }
}

private struct TaskGlyph: View {
    let look: TaskLook
    @Environment(\.metalColorway) private var colorway
    var body: some View {
        MetalIcon(look.icon, size: 16).foregroundStyle(look.tint ?? colorway.tokens.ink3.color)
    }
}

/// A task's first line as plain text: Markdown markers (`#`, `**`, list bullets) left out.
func firstLine(_ s: String) -> String {
    MarkdownBlock.plainFirstLine(s)
}

/// MetalUI's dialog plate for an error, with one OK key.
struct ErrorDialog: ViewModifier {
    @Binding var message: String?

    func body(content: Content) -> some View {
        content.sheet(isPresented: Binding(get: { message != nil }, set: { if !$0 { message = nil } })) {
            MetalDialogPopup(t("出错了", "Something went wrong")) {
                Text(message ?? "").metalType(MetalType.body).ink(.secondary).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            } actions: {
                MetalButton(t("好", "OK"), cap: .primary) { message = nil }.keyboardShortcut(.defaultAction)
            }
        }
    }
}

extension View {
    func errorDialog(_ message: Binding<String?>) -> some View { modifier(ErrorDialog(message: message)) }
}

// ───────────────────────── hosting

/// Views that AppKit hosts (the board, settings, the menu bar panel) are in no SwiftUI scene, so their
/// `scenePhase` reads `.background`, and MetalUI pauses its running animations there (the connectors' current
/// stood still). This gives them their window's: active while any of it is on screen, background while hidden.
struct HostedScene<Content: View>: View {
    let content: Content
    @State private var phase: ScenePhase = .active

    init(_ content: Content) { self.content = content }

    var body: some View {
        content
            .environment(\.scenePhase, phase)
            .background(WindowVisibility { visible in phase = visible ? .active : .background })
    }
}

/// Reports whether the window holding it can be seen (`NSWindow.occlusionState`).
private struct WindowVisibility: NSViewRepresentable {
    let changed: (Bool) -> Void

    func makeNSView(context: Context) -> Probe { Probe(changed: changed) }
    func updateNSView(_ view: Probe, context: Context) { view.changed = changed }

    final class Probe: NSView {
        var changed: (Bool) -> Void
        private var token: NSObjectProtocol?

        init(changed: @escaping (Bool) -> Void) {
            self.changed = changed
            super.init(frame: .zero)
        }
        required init?(coder: NSCoder) { fatalError() }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let token { NotificationCenter.default.removeObserver(token) }
            token = nil
            guard let window else { return }
            token = NotificationCenter.default.addObserver(forName: NSWindow.didChangeOcclusionStateNotification,
                                                           object: window, queue: .main) { [weak self] note in
                guard let w = note.object as? NSWindow else { return }
                self?.changed(w.occlusionState.contains(.visible))
            }
            changed(window.occlusionState.contains(.visible) || !window.isVisible)
        }

        deinit { if let token { NotificationCenter.default.removeObserver(token) } }
    }
}
