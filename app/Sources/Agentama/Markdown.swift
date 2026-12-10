import MetalUI
import SwiftUI

/// One block of Markdown as agents write it. Tables stay monospaced text: wide ones scroll instead of wrapping.
enum MarkdownBlock: Equatable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case item(indent: Int, marker: String, text: String)
    case quote(String)
    case code(String)
    case table(String)
    case rule

    static func parse(_ source: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        var quote: [String] = []
        var table: [String] = []
        var code: [String]? = nil
        var fence = ""

        func flush() {
            if !paragraph.isEmpty { blocks.append(.paragraph(paragraph.joined(separator: "\n"))); paragraph = [] }
            if !quote.isEmpty { blocks.append(.quote(quote.joined(separator: "\n"))); quote = [] }
            if !table.isEmpty { blocks.append(.table(table.joined(separator: "\n"))); table = [] }
        }

        for raw in source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if var lines = code {
                if line.hasPrefix(fence) && line.allSatisfy({ $0 == fence.first }) {
                    blocks.append(.code(lines.joined(separator: "\n")))
                    code = nil
                } else {
                    lines.append(raw)
                    code = lines
                }
                continue
            }
            if line.hasPrefix("```") || line.hasPrefix("~~~") {
                flush()
                fence = String(line.prefix { $0 == line.first! })
                code = []
                continue
            }
            if line.isEmpty { flush(); continue }
            if line.hasPrefix("|") {
                if !table.isEmpty || paragraph.isEmpty { flush(); table.append(line); continue }
            } else if !table.isEmpty {
                flush()
            }
            if let m = line.firstMatch(of: #/^(#{1,6})\s+(.*?)\s*#*$/#) {
                flush()
                blocks.append(.heading(level: m.1.count, text: String(m.2)))
                continue
            }
            if line.count >= 3, let c = line.first, "-*_".contains(c), line.allSatisfy({ $0 == c || $0 == " " }) {
                flush()
                blocks.append(.rule)
                continue
            }
            if let m = line.firstMatch(of: #/^>\s?(.*)$/#) {
                if !paragraph.isEmpty { flush() }
                quote.append(String(m.1))
                continue
            }
            if let m = raw.firstMatch(of: #/^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/#) {
                flush()
                let indent = m.1.reduce(0) { $0 + ($1 == "\t" ? 4 : 1) } / 2
                var marker = String(m.2)
                var text = String(m.3)
                if "-*+".contains(marker) {
                    marker = "•"
                    if let t = text.firstMatch(of: #/^\[([ xX])\]\s+(.*)$/#) {
                        marker = t.1 == " " ? "☐" : "☑"
                        text = String(t.2)
                    }
                }
                blocks.append(.item(indent: indent, marker: marker, text: text))
                continue
            }
            if !quote.isEmpty { flush() }
            paragraph.append(line)
        }
        if let lines = code { blocks.append(.code(lines.joined(separator: "\n"))) } // fence never closed
        flush()
        return blocks
    }

    /// Bold, italics, `code`, links and ~~strikethrough~~ inside one block; line breaks kept as written.
    static func inline(_ s: String) -> AttributedString {
        (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
    }

    /// One line of plain text for list rows and notifications: no `#`, list markers or inline markup.
    static func plainFirstLine(_ source: String) -> String {
        for block in parse(source) {
            let text: String
            switch block {
            case let .heading(_, t), let .paragraph(t), let .item(_, _, t), let .quote(t): text = t
            case let .code(t), let .table(t): text = t
            case .rule: continue
            }
            let first = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
            let plain = String(inline(first).characters).trimmingCharacters(in: .whitespaces)
            if !plain.isEmpty { return plain }
        }
        return ""
    }
}

/// Renders Markdown text (task texts and answers) in MetalUI's type roles and inks.
struct MarkdownView: View {
    let source: String
    @Environment(\.metalColorway) private var colorway

    var body: some View {
        VStack(alignment: .leading, spacing: MetalSpace.s8) {
            ForEach(Array(MarkdownBlock.parse(source).enumerated()), id: \.offset) { _, block in
                view(for: block)
            }
        }
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func view(for block: MarkdownBlock) -> some View {
        switch block {
        case let .heading(level, text):
            Text(MarkdownBlock.inline(text))
                .metalType(level == 1 ? MetalType.display : level == 2 ? MetalType.title : MetalType.ui)
                .ink(.primary)
                .padding(.top, MetalSpace.s4)
        case let .paragraph(text):
            Text(MarkdownBlock.inline(text)).metalType(MetalType.body).ink(.primary).fixedSize(horizontal: false, vertical: true)
        case let .item(indent, marker, text):
            HStack(alignment: .firstTextBaseline, spacing: MetalSpace.s6) {
                Text(marker).metalType(MetalType.body).ink(.tertiary).monospacedDigit()
                Text(MarkdownBlock.inline(text)).metalType(MetalType.body).ink(.primary).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.leading, CGFloat(indent) * 16)
        case let .quote(text):
            HStack(alignment: .top, spacing: MetalSpace.s8) {
                RoundedRectangle(cornerRadius: 1).fill(colorway.tokens.rule.color).frame(width: 3)
                Text(MarkdownBlock.inline(text)).metalType(MetalType.body).ink(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        case let .code(text):
            MetalWell(.field) {
                Text(text)
                    .metalType(MetalType.code).ink(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(MetalSpace.s12)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        case let .table(text):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(text).metalType(MetalType.code).ink(.primary).fixedSize()
            }
        case .rule:
            MetalRule(.horizontal)
        }
    }
}
