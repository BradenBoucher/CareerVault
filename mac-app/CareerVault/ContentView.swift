//
//  ContentView.swift
//  Two-pane layout: file list on the left, preview on the right.
//

import SwiftUI
import UniformTypeIdentifiers
import AppKit
import PDFKit

struct ContentView: View {
    @StateObject private var vault = VaultManager()
    @State private var selection: VaultFile.ID?
    @State private var isDropTargeted = false

    var body: some View {
        NavigationSplitView {
            sidebar
                .frame(minWidth: 240)
        } detail: {
            detail
        }
        .navigationTitle("CareerVault")
        .toolbar { toolbarContent }
        .task {
            await vault.refreshServerStatus()
        }
        .onChange(of: vault.files.count) { _, _ in
            // If the current selection was deleted from outside, clear it.
            if let sel = selection, !vault.files.contains(where: { $0.id == sel }) {
                selection = nil
            }
        }
    }

    // MARK: - Sidebar (file list)

    private var sidebar: some View {
        List(selection: $selection) {
            if vault.files.isEmpty {
                emptyState
            } else {
                ForEach(groupedFiles, id: \.folder) { group in
                    Section(header: Text(group.folder.isEmpty ? "Vault root" : group.folder)) {
                        ForEach(group.files) { file in
                            FileRow(file: file)
                                .tag(file.id)
                                .contextMenu {
                                    Button("Reveal in Finder") { vault.revealInFinder(file) }
                                    Divider()
                                    Button("Move to Trash", role: .destructive) {
                                        vault.deleteFile(file)
                                    }
                                }
                        }
                    }
                }
            }
        }
        .listStyle(.sidebar)
        .background(
            isDropTargeted
                ? Color.accentColor.opacity(0.15)
                : Color.clear
        )
        .onDrop(of: [.fileURL], isTargeted: $isDropTargeted, perform: handleDrop)
        .overlay(alignment: .bottom) {
            ServerStatusBar(status: vault.serverStatus, refresh: {
                Task { await vault.refreshServerStatus() }
            })
        }
    }

    private var emptyState: some View {
        VStack(spacing: 8) {
            Image(systemName: "tray")
                .font(.system(size: 32))
                .foregroundStyle(.secondary)
            Text("Vault is empty")
                .font(.headline)
            Text("Drag files here to add them to your library.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }

    // MARK: - Detail (preview)

    @ViewBuilder
    private var detail: some View {
        if let id = selection, let file = vault.files.first(where: { $0.id == id }) {
            FilePreview(file: file)
        } else {
            VStack(spacing: 8) {
                Image(systemName: "doc.text")
                    .font(.system(size: 48))
                    .foregroundStyle(.secondary)
                Text("Select a file to preview")
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // MARK: - Toolbar

    @ToolbarContentBuilder
    private var toolbarContent: some ToolbarContent {
        ToolbarItemGroup(placement: .primaryAction) {
            Button {
                vault.revealVaultInFinder()
            } label: {
                Label("Reveal in Finder", systemImage: "folder")
            }
            Button {
                vault.reload()
                Task { await vault.refreshServerStatus() }
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise")
            }
            Button {
                addFilesViaPanel()
            } label: {
                Label("Add Files…", systemImage: "plus")
            }
        }
    }

    // MARK: - Actions

    private func handleDrop(_ providers: [NSItemProvider]) -> Bool {
        var imported = 0
        for provider in providers {
            _ = provider.loadObject(ofClass: URL.self) { url, _ in
                guard let url else { return }
                DispatchQueue.main.async {
                    if vault.importFile(from: url) != nil { imported += 1 }
                }
            }
        }
        return !providers.isEmpty
    }

    private func addFilesViaPanel() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        // Allow anything — server will pick out the formats it understands.
        panel.allowsOtherFileTypes = true
        if panel.runModal() == .OK {
            for url in panel.urls {
                vault.importFile(from: url)
            }
        }
    }

    // MARK: - Grouping helpers

    private struct FileGroup {
        let folder: String
        let files: [VaultFile]
    }

    private var groupedFiles: [FileGroup] {
        let groups = Dictionary(grouping: vault.files) { $0.folder }
        return groups
            .map { FileGroup(folder: $0.key, files: $0.value) }
            .sorted { lhs, rhs in
                // Vault root first, then alphabetical
                if lhs.folder.isEmpty { return true }
                if rhs.folder.isEmpty { return false }
                return lhs.folder.lowercased() < rhs.folder.lowercased()
            }
    }
}

// MARK: - Subviews

private struct FileRow: View {
    let file: VaultFile

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: iconName)
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 1) {
                Text(file.name)
                    .lineLimit(1)
                Text(sizeString)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var iconName: String {
        switch file.url.pathExtension.lowercased() {
        case "md", "markdown": return "text.alignleft"
        case "txt", "text":    return "doc.plaintext"
        case "pdf":            return "doc.richtext"
        case "docx":           return "doc.text"
        case "rtf":            return "doc.append"
        case "html", "htm":    return "globe"
        default:               return "doc"
        }
    }

    private var sizeString: String {
        ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file)
    }
}

private struct ServerStatusBar: View {
    let status: VaultManager.ServerStatus
    let refresh: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: 8, height: 8)
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
            Spacer()
            Button {
                refresh()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.caption)
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(.bar)
    }

    private var color: Color {
        switch status {
        case .running: return .green
        case .notRunning: return .red
        case .unknown: return .gray
        }
    }

    private var label: String {
        switch status {
        case .running(let n): return "Server running · \(n) files"
        case .notRunning: return "Server not running"
        case .unknown: return "Checking server…"
        }
    }
}

private struct FilePreview: View {
    let file: VaultFile
    @State private var textContent: String? = nil

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                header
                Divider()
                preview
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .task(id: file.id) {
            // Load text only for text-ish formats; PDFs use PDFKit directly.
            let ext = file.url.pathExtension.lowercased()
            if ["md", "markdown", "txt", "text"].contains(ext) {
                textContent = try? String(contentsOf: file.url, encoding: .utf8)
            } else {
                textContent = nil
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(file.name).font(.title3).bold()
            HStack(spacing: 12) {
                Text(file.relativePath)
                Text(ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file))
                Text(file.modified.formatted(date: .abbreviated, time: .shortened))
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var preview: some View {
        let ext = file.url.pathExtension.lowercased()
        switch ext {
        case "md", "markdown":
            markdownView(textContent ?? "")
        case "txt", "text":
            Text(textContent ?? "")
                .font(.system(.body, design: .monospaced))
                .textSelection(.enabled)
        case "pdf":
            PDFKitView(url: file.url)
                .frame(minHeight: 600)
        default:
            // docx / rtf / html — we don't render natively; let the user open externally.
            binaryHint
        }
    }

    @ViewBuilder
    private func markdownView(_ text: String) -> some View {
        if let attributed = try? AttributedString(
            markdown: text,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            Text(attributed).textSelection(.enabled)
        } else {
            Text(text).textSelection(.enabled)
        }
    }

    private var binaryHint: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Preview not available in-app for this format.")
                .foregroundStyle(.secondary)
            Text("The server still reads and indexes this file. To view it, open it in its native app.")
                .font(.caption)
                .foregroundStyle(.secondary)
            HStack {
                Button("Open with default app") {
                    NSWorkspace.shared.open(file.url)
                }
                Button("Reveal in Finder") {
                    NSWorkspace.shared.activateFileViewerSelecting([file.url])
                }
            }
        }
    }
}

/// Thin SwiftUI wrapper around PDFKit's PDFView.
private struct PDFKitView: NSViewRepresentable {
    let url: URL

    func makeNSView(context: Context) -> PDFView {
        let v = PDFView()
        v.autoScales = true
        v.document = PDFDocument(url: url)
        return v
    }

    func updateNSView(_ nsView: PDFView, context: Context) {
        if nsView.document?.documentURL != url {
            nsView.document = PDFDocument(url: url)
        }
    }
}
