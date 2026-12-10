import AppKit
import Combine
import MetalUI
import SwiftUI

/// The menu bar item and its panel. The item shows a MetalUI glyph (template, like every menu bar icon)
/// and how many things need you; the panel is a borderless window that draws its own MetalUI surface.
@MainActor
final class StatusBarController: NSObject, NSWindowDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let model: AppModel
    private var panel: NSPanel?
    private var watch: AnyCancellable?
    private var monitors: [Any] = []
    private var closedAt = Date.distantPast

    /// Room around the surface for its shadow; the window is this much bigger than what you see.
    static let shadowRoom: CGFloat = 18

    init(model: AppModel) {
        self.model = model
        super.init()
        item.button?.target = self
        item.button?.action = #selector(toggle)
        item.button?.imagePosition = .imageLeading
        update()
        watch = model.objectWillChange.sink { [weak self] _ in
            DispatchQueue.main.async { self?.update() } // after the change lands
        }
    }

    private func update() {
        guard let button = item.button else { return }
        let icon: MetalIconName
        if case .failed = model.connection { icon = .syncError }
        else if model.needsYou > 0 { icon = .bell }
        else if model.anyBusy { icon = .synced }
        else { icon = .group }
        button.image = Self.glyph(icon)
        button.title = model.needsYou > 0 ? " \(model.needsYou)" : ""
        button.toolTip = "agentama"
    }

    /// MetalUI's icons are custom symbols in its asset catalog: SwiftUI's `Image` finds them, AppKit's
    /// `NSImage(symbolName:bundle:)` returns nil. So the glyph is drawn by SwiftUI and handed over as a template
    /// image, which the menu bar tints for light, dark and highlighted.
    private static var glyphs: [MetalIconName: NSImage] = [:]

    private static func glyph(_ icon: MetalIconName) -> NSImage? {
        if let cached = glyphs[icon] { return cached }
        let size: CGFloat = 16
        let renderer = ImageRenderer(content:
            Image(icon.symbolName(forPointSize: size), bundle: MetalIconBundle.bundle)
                .renderingMode(.template)
                .resizable()
                .scaledToFit()
                .foregroundStyle(.black)
                .frame(width: size, height: size)
        )
        renderer.scale = NSScreen.screens.map(\.backingScaleFactor).max() ?? 2
        guard let image = renderer.nsImage else { return nil }
        image.isTemplate = true
        glyphs[icon] = image
        return image
    }

    @objc func toggle() {
        if panel != nil { close(); return }
        // A click on the item first takes the key away from the panel (closing it): don't reopen it.
        if Date().timeIntervalSince(closedAt) < 0.3 { return }
        show()
    }

    private func show() {
        let host = NSHostingController(rootView: HostedScene(PanelChrome().environmentObject(model)))
        host.sizingOptions = [.preferredContentSize]
        let p = KeyPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.contentViewController = host
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false // the surface draws its own
        p.level = .statusBar
        p.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        p.isReleasedWhenClosed = false
        p.hidesOnDeactivate = false
        p.delegate = self
        panel = p
        place()
        p.makeKeyAndOrderFront(nil)
        DispatchQueue.main.async { p.makeFirstResponder(nil) } // no focus ring on the first key
        item.button?.highlight(true)

        // Close on a click in another app, and on Escape.
        if let m = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown], handler: { [weak self] _ in
            Task { @MainActor in self?.close() }
        }) { monitors.append(m) }
        if let m = NSEvent.addLocalMonitorForEvents(matching: .keyDown, handler: { [weak self] e in
            if e.keyCode == 53, e.window === self?.panel { Task { @MainActor in self?.close() }; return nil }
            return e
        }) { monitors.append(m) }
    }

    func close() {
        guard let p = panel else { return }
        panel = nil
        p.delegate = nil
        p.orderOut(nil)
        monitors.forEach(NSEvent.removeMonitor)
        monitors = []
        closedAt = Date()
        item.button?.highlight(false)
    }

    /// Under the item, its surface 4 pt below the menu bar, kept on screen.
    private func place() {
        guard let p = panel, let anchor = item.button?.window?.frame, let screen = item.button?.window?.screen ?? NSScreen.main else { return }
        let size = p.frame.size
        let visible = screen.visibleFrame
        let room = Self.shadowRoom
        var x = anchor.minX - room
        x = min(x, visible.maxX - size.width + room / 2)
        x = max(x, visible.minX - room / 2)
        let top = visible.maxY - 4 + room
        p.setFrameOrigin(NSPoint(x: x, y: top - size.height))
    }

    // The panel grows and shrinks with its content: keep its top edge where it was.
    func windowDidResize(_ notification: Notification) { place() }
    func windowDidResignKey(_ notification: Notification) { close() }
}

/// A borderless panel that can still take the keyboard (Escape, buttons by keyboard).
private final class KeyPanel: NSPanel {
    override var canBecomeKey: Bool { true }
}
