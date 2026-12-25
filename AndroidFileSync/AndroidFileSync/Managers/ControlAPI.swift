//
//  ControlAPI.swift
//  AndroidFileSync
//
//  Wire types and device helpers for the local MCP control endpoint (ControlServer.swift).
//  Field names are the JSON keys used by mcp-server/src/appClient.js.
//

import Foundation

// MARK: - Shared shapes

nonisolated struct ControlDeviceStatus: Codable, Sendable {
    let connected: Bool
    let deviceName: String
    let deviceSerial: String?
    let connectionType: String
    let currentPath: String
    let selectionCount: Int
}

nonisolated struct ControlEntry: Codable, Sendable {
    let name: String
    let path: String
    let isDirectory: Bool
    let size: UInt64
    /// ISO 8601, when known.
    let modified: String?

    init(name: String, path: String, isDirectory: Bool, size: UInt64, modified: Date?) {
        self.name = name
        self.path = path
        self.isDirectory = isDirectory
        self.size = size
        self.modified = modified?.formatted(.iso8601)
    }
}

nonisolated struct ControlFailure: Codable, Sendable {
    let item: String
    let error: String
}

nonisolated struct ControlMove: Codable, Sendable {
    let from: String
    let to: String
}

// MARK: - Requests

nonisolated struct ControlPathRequest: Decodable, Sendable { let path: String? }
nonisolated struct ControlListRequest: Decodable, Sendable { let path: String?; let includeHidden: Bool? }
nonisolated struct ControlRenameRequest: Decodable, Sendable { let path: String?; let newName: String? }
nonisolated struct ControlCreateFolderRequest: Decodable, Sendable { let parentPath: String?; let name: String? }
nonisolated struct ControlPathsRequest: Decodable, Sendable { let paths: [String]? }
nonisolated struct ControlIdsRequest: Decodable, Sendable { let ids: [String]? }
nonisolated struct ControlTransferRequest: Decodable, Sendable {
    let paths: [String]?
    let destination: String?
    let onConflict: String?
}
nonisolated struct ControlDownloadRequest: Decodable, Sendable {
    let paths: [String]?
    let localDirectory: String?
    let onConflict: String?
}
nonisolated struct ControlUploadRequest: Decodable, Sendable {
    let localPaths: [String]?
    let destination: String?
    let onConflict: String?
}
nonisolated struct ControlBatchRenameRequest: Decodable, Sendable {
    nonisolated struct Item: Decodable, Sendable { let path: String?; let newName: String? }
    let renames: [Item]?
}

// MARK: - Responses

nonisolated struct ControlStatusResponse: Encodable, Sendable {
    let ok = true
    let apiVersion: Int
    let appVersion: String
    let ready: Bool
    let device: ControlDeviceStatus?
}
nonisolated struct ControlListResponse: Encodable, Sendable { let path: String; let count: Int; let entries: [ControlEntry] }
nonisolated struct ControlSelectionResponse: Encodable, Sendable { let currentPath: String; let items: [ControlEntry] }
nonisolated struct ControlCurrentPathResponse: Encodable, Sendable { let currentPath: String }
nonisolated struct ControlRenameResponse: Encodable, Sendable { let oldPath: String; let newPath: String }
nonisolated struct ControlCreatedResponse: Encodable, Sendable { let path: String }
nonisolated struct ControlTrashResponse: Encodable, Sendable { let trashed: [String]; let failed: [ControlFailure] }
nonisolated struct ControlTrashItem: Encodable, Sendable {
    let id: String
    let name: String
    let originalPath: String
    let isDirectory: Bool
    let deletedAt: String
}
nonisolated struct ControlTrashListResponse: Encodable, Sendable { let items: [ControlTrashItem] }
nonisolated struct ControlRestoreResponse: Encodable, Sendable {
    nonisolated struct Restored: Encodable, Sendable { let id: String; let path: String }
    let restored: [Restored]
    let failed: [ControlFailure]
}
nonisolated struct ControlTransferResponse: Encodable, Sendable {
    let done: [ControlMove]
    let skipped: [String]
    let failed: [ControlFailure]
}
nonisolated struct ControlQueueResponse: Encodable, Sendable {
    let queuedCount: Int
    let totalBytes: UInt64
    let skipped: [String]
    let failed: [ControlFailure]
    /// Up to 50 of the queued destination paths.
    let sample: [String]
}
nonisolated struct ControlTransfersResponse: Encodable, Sendable {
    nonisolated struct Progress: Encodable, Sendable {
        let active: Bool
        let completed: Int
        let total: Int
        let scanning: Bool
    }
    let downloads: Progress
    let uploads: Progress
}
nonisolated struct ControlBatchRenameResponse: Encodable, Sendable {
    let renamed: [ControlRenameResponse]
    let failed: [ControlFailure]
}

// MARK: - Limits & policies

nonisolated enum ControlLimits {
    static let maxPaths = 500
    static let maxRenames = 1000
}

/// What to do when the destination already has an item with the same name.
/// Overwriting is deliberately not offered over the control API.
nonisolated enum ControlConflictPolicy: String, Sendable {
    case fail
    case skip
    case keepBoth = "keep_both"

    static func parse(_ raw: String?, allowed: [ControlConflictPolicy]) throws -> ControlConflictPolicy {
        guard let raw, !raw.isEmpty else { return .fail }
        guard let policy = ControlConflictPolicy(rawValue: raw), allowed.contains(policy) else {
            throw ControlError.badRequest("`onConflict` must be one of: \(allowed.map(\.rawValue).joined(separator: ", ")).")
        }
        return policy
    }
}

extension ControlValidation {
    static func devicePaths(_ raw: [String]?, max: Int = ControlLimits.maxPaths) throws -> [String] {
        guard let raw, !raw.isEmpty else { throw ControlError.badRequest("`paths` must list at least one path.") }
        guard raw.count <= max else { throw ControlError.badRequest("At most \(max) paths per request.") }
        var seen = Set<String>()
        return try raw.map { try devicePath($0) }.filter { seen.insert($0).inserted }
    }

    /// Refuses storage roots and the app's own Trash folder for trash / move / rename operations.
    static func ensureModifiable(_ path: String) throws {
        let components = path.split(separator: "/")
        let isStorageVolume = components.count == 2 && components[0] == "storage"   // /storage/XXXX-XXXX (SD card)
        if path == "/sdcard" || path == "/storage" || path == "/storage/emulated" || isStorageVolume
            || AndroidStorageAccess.storageRoot(for: path) == path {
            throw ControlError.badRequest("Refusing to modify the storage root \(path).")
        }
        if path.contains("/.AndroidFileSync_Trash") {
            throw ControlError.badRequest("Items inside the app's Trash are managed with list_trash / restore_from_trash.")
        }
    }

    /// Refuses requests where one path is inside another requested path: moving the folder
    /// first would make the inner item fail and leave the batch half done.
    static func rejectNested(_ paths: [String]) throws {
        for path in paths {
            if let outer = paths.first(where: { path.hasPrefix($0 + "/") }) {
                throw ControlError.badRequest("\(path) is inside \(outer), which is also listed. List only \(outer).")
            }
        }
    }

    /// Absolute Mac path (a leading ~ is expanded).
    static func localPath(_ raw: String?, field: String) throws -> String {
        guard let raw, !raw.isEmpty else { throw ControlError.badRequest("`\(field)` is required.") }
        let expanded = (raw as NSString).expandingTildeInPath
        guard expanded.hasPrefix("/") else { throw ControlError.badRequest("`\(field)` must be an absolute Mac path.") }
        guard !expanded.contains("\0") else { throw ControlError.badRequest("`\(field)` contains a NUL byte.") }
        return (expanded as NSString).standardizingPath
    }

    static func join(_ dir: String, _ name: String) -> String {
        dir.hasSuffix("/") ? dir + name : dir + "/" + name
    }
}

// MARK: - Device helpers

enum ControlDevice {
    private static func shell(_ command: String) async -> (code: Int32, out: String, err: String) {
        let (code, out, err) = await Shell.runAsync(ADBManager.getADBPath(), args: ADBManager.deviceArgs(["shell", command]))
        return (code, out, err)
    }

    private static func quote(_ path: String) -> String {
        "'" + FileNameHelper.escapeForSingleQuotedShell(path) + "'"
    }

    static func kind(of path: String) async -> (exists: Bool, isDirectory: Bool) {
        let q = quote(path)
        let (_, out, _) = await shell("if [ -d \(q) ]; then echo d; elif [ -e \(q) ]; then echo f; else echo n; fi")
        switch out.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "d": return (true, true)
        case "f": return (true, false)
        default: return (false, false)
        }
    }

    static func exists(_ path: String) async -> Bool {
        await kind(of: path).exists
    }

    /// File size in bytes (0 if unknown).
    static func size(of path: String) async -> UInt64 {
        let (_, out, _) = await shell("stat -c %s \(quote(path)) 2>/dev/null")
        return UInt64(out.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
    }

    static func list(_ path: String, includeHidden: Bool) async throws -> [ControlEntry] {
        let info = await kind(of: path)
        guard info.exists else { throw ControlError(httpStatus: 404, code: "not_found", message: "\(path) does not exist on the device.") }
        guard info.isDirectory else { throw ControlError.badRequest("\(path) is a file, not a folder.") }
        let files = try await ADBManager.listFiles(path: path)
        return files
            .filter { $0.name != "." && $0.name != ".." && (includeHidden || !$0.name.hasPrefix(".")) }
            .sorted { ($0.isDirectory ? 0 : 1, $0.name.lowercased()) < ($1.isDirectory ? 0 : 1, $1.name.lowercased()) }
            .map { ControlEntry(name: $0.name, path: $0.path, isDirectory: $0.isDirectory, size: $0.size, modified: $0.modificationDate) }
    }
}
