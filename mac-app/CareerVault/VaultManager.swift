//
//  VaultManager.swift
//  Read/write/delete operations on ~/CareerVault.
//  Observable so the UI auto-refreshes when files change.
//

import Foundation
import Combine
import AppKit

@MainActor
final class VaultManager: ObservableObject {
    /// Root directory: ~/CareerVault
    let vaultURL: URL

    @Published private(set) var files: [VaultFile] = []
    @Published var serverStatus: ServerStatus = .unknown

    enum ServerStatus { case unknown, running(fileCount: Int), notRunning }

    private var fsEventSource: DispatchSourceFileSystemObject?
    private var fileDescriptor: Int32 = -1

    init() {
        self.vaultURL = FileManager.default
            .homeDirectoryForCurrentUser
            .appendingPathComponent("CareerVault", isDirectory: true)
        ensureVaultDirExists()
        reload()
        startWatching()
    }

    deinit {
        fsEventSource?.cancel()
        if fileDescriptor >= 0 { close(fileDescriptor) }
    }

    // MARK: - Reading

    /// Re-scan the vault and update the published file list.
    func reload() {
        files = scan(vaultURL).sorted { $0.relativePath.lowercased() < $1.relativePath.lowercased() }
    }

    /// Recursively walk the vault; return any file we know how to display or send to the server.
    private func scan(_ root: URL) -> [VaultFile] {
        let allowed: Set<String> = [
            "md", "markdown", "txt", "text",
            "pdf", "docx", "rtf", "html", "htm"
        ]
        var out: [VaultFile] = []
        let fm = FileManager.default
        guard let enumerator = fm.enumerator(
            at: root,
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return out }

        for case let url as URL in enumerator {
            guard allowed.contains(url.pathExtension.lowercased()) else { continue }
            let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey])
            guard values?.isRegularFile == true else { continue }
            let rel = url.path.replacingOccurrences(of: root.path + "/", with: "")
            out.append(VaultFile(
                url: url,
                relativePath: rel,
                size: values?.fileSize ?? 0,
                modified: values?.contentModificationDate ?? .distantPast
            ))
        }
        return out
    }

    // MARK: - Writing

    /// Copy a source URL into the vault root (or a subfolder of it).
    /// Returns the destination URL or nil on failure.
    @discardableResult
    func importFile(from source: URL, subfolder: String? = nil) -> URL? {
        let fm = FileManager.default
        var destDir = vaultURL
        if let sub = subfolder, !sub.isEmpty {
            destDir = destDir.appendingPathComponent(sub, isDirectory: true)
            try? fm.createDirectory(at: destDir, withIntermediateDirectories: true)
        }
        let destURL = destDir.appendingPathComponent(source.lastPathComponent)
        // If a file with the same name exists, append a timestamp
        let finalURL = uniqueDestination(for: destURL)
        do {
            try fm.copyItem(at: source, to: finalURL)
            reload()
            return finalURL
        } catch {
            NSLog("CareerVault: importFile failed: \(error)")
            return nil
        }
    }

    /// Delete a file from the vault.
    func deleteFile(_ file: VaultFile) {
        do {
            try FileManager.default.trashItem(at: file.url, resultingItemURL: nil)
            reload()
        } catch {
            NSLog("CareerVault: deleteFile failed: \(error)")
        }
    }

    /// Reveal the vault folder in Finder.
    func revealVaultInFinder() {
        NSWorkspace.shared.activateFileViewerSelecting([vaultURL])
    }

    /// Reveal a specific file in Finder.
    func revealInFinder(_ file: VaultFile) {
        NSWorkspace.shared.activateFileViewerSelecting([file.url])
    }

    // MARK: - Server health

    /// Ping localhost:7878/health to update the server status indicator.
    func refreshServerStatus() async {
        guard let url = URL(string: "http://127.0.0.1:7878/health") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2
        do {
            let (data, response) = try await URLSession.shared.data(for: req)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                serverStatus = .notRunning; return
            }
            let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            let count = (json?["files"] as? Int) ?? 0
            serverStatus = .running(fileCount: count)
        } catch {
            serverStatus = .notRunning
        }
    }

    // MARK: - Private helpers

    private func ensureVaultDirExists() {
        try? FileManager.default.createDirectory(
            at: vaultURL, withIntermediateDirectories: true
        )
    }

    private func uniqueDestination(for url: URL) -> URL {
        let fm = FileManager.default
        if !fm.fileExists(atPath: url.path) { return url }
        let ext = url.pathExtension
        let base = url.deletingPathExtension().lastPathComponent
        let dir = url.deletingLastPathComponent()
        let stamp = ISO8601DateFormatter().string(from: Date())
            .replacingOccurrences(of: ":", with: "-")
        return dir
            .appendingPathComponent("\(base)-\(stamp)")
            .appendingPathExtension(ext)
    }

    /// Watch the vault directory; auto-reload on changes from outside the app.
    private func startWatching() {
        let fd = open(vaultURL.path, O_EVTONLY)
        guard fd >= 0 else { return }
        fileDescriptor = fd
        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd,
            eventMask: [.write, .delete, .rename],
            queue: .main
        )
        source.setEventHandler { [weak self] in
            self?.reload()
        }
        source.setCancelHandler { [weak self] in
            if let fd = self?.fileDescriptor, fd >= 0 { close(fd) }
        }
        source.resume()
        fsEventSource = source
    }
}

struct VaultFile: Identifiable, Hashable {
    let url: URL
    let relativePath: String
    let size: Int
    let modified: Date

    var id: URL { url }
    var name: String { url.lastPathComponent }
    var folder: String {
        let parts = relativePath.split(separator: "/")
        return parts.count > 1 ? String(parts.dropLast().joined(separator: "/")) : ""
    }
}
