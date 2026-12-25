//
//  ControlServer.swift
//  AndroidFileSync
//
//  Local automation endpoint used by the AndroidFileSync MCP server (see /mcp-server).
//
//  - Listens on 127.0.0.1 only, never on external interfaces.
//  - Every request must carry `Authorization: Bearer <token>`. The token is random per
//    launch and is written, together with the port, to a discovery file readable only
//    by the current user (0600):
//      ~/Library/Application Support/AndroidFileSync/mcp-control.json
//  - Requests carrying an `Origin` header are rejected so web pages cannot reach it.
//  - Off by default. Enable from the app menu ("Allow MCP Control") or with
//      defaults write com.santosh.AndroidFileSync1 mcpControlEnabled -bool true
//
//  Routes (JSON in, JSON out):
//    GET  /v1/status                                  → app / device state
//    POST /v1/rename  {"path": "...", "newName": "..."} → {"oldPath", "newPath"}
//

import Foundation
import Network
import Security

// MARK: - Bridge to live UI state

/// ContentView owns the managers and the current folder, so it registers the handlers
/// that the control server calls. Running actions through the same managers as the UI
/// keeps the file list, progress text and error state in sync.
final class AppControlBridge {
    static let shared = AppControlBridge()

    nonisolated struct Status: Encodable, Sendable {
        let connected: Bool
        let deviceName: String
        let deviceSerial: String?
        let connectionType: String
        let currentPath: String
    }

    var statusProvider: (() -> Status)?
    /// Renames the item at `path` to `newName` (same folder) and returns the new path.
    var renameHandler: ((_ path: String, _ newName: String) async throws -> String)?

    private init() {}
}

// MARK: - Errors

nonisolated struct ControlError: Error, Sendable {
    let httpStatus: Int
    let code: String
    let message: String

    static func badRequest(_ message: String) -> ControlError {
        ControlError(httpStatus: 400, code: "invalid_argument", message: message)
    }
    static let unauthorized = ControlError(httpStatus: 401, code: "unauthorized",
                                           message: "Missing or invalid bearer token.")
    static let forbiddenOrigin = ControlError(httpStatus: 403, code: "forbidden",
                                              message: "Browser requests are not allowed.")
    static let notFound = ControlError(httpStatus: 404, code: "not_found", message: "Unknown route.")
    static let methodNotAllowed = ControlError(httpStatus: 405, code: "method_not_allowed",
                                               message: "Method not allowed for this route.")
    static let tooLarge = ControlError(httpStatus: 413, code: "payload_too_large",
                                       message: "Request body is too large.")
    static let notConnected = ControlError(httpStatus: 409, code: "device_not_connected",
                                           message: "No Android device is connected.")
    static let unavailable = ControlError(httpStatus: 503, code: "unavailable",
                                          message: "The main window is not ready yet.")
}

// MARK: - Input validation

nonisolated enum ControlValidation {
    /// Validates an absolute device path and returns it without a trailing slash.
    static func devicePath(_ raw: String?) throws -> String {
        guard var path = raw, !path.isEmpty else {
            throw ControlError.badRequest("`path` is required.")
        }
        guard path.hasPrefix("/") else {
            throw ControlError.badRequest("`path` must be an absolute device path, e.g. /sdcard/DCIM/a.jpg.")
        }
        guard !path.contains("\0") else { throw ControlError.badRequest("`path` contains a NUL byte.") }
        while path.count > 1 && path.hasSuffix("/") { path.removeLast() }
        guard path != "/" else { throw ControlError.badRequest("Cannot rename the root directory.") }
        let components = path.split(separator: "/")
        guard !components.contains("..") && !components.contains(".") else {
            throw ControlError.badRequest("`path` must not contain '.' or '..' components.")
        }
        return path
    }

    /// Validates a new file name: a single path component, never a path.
    static func fileName(_ raw: String?) throws -> String {
        let name = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { throw ControlError.badRequest("`newName` cannot be empty.") }
        guard !name.contains("/") else {
            throw ControlError.badRequest("`newName` must be a name, not a path (no '/'). Renaming never moves an item.")
        }
        guard !name.contains("\0") else { throw ControlError.badRequest("`newName` contains a NUL byte.") }
        guard name != "." && name != ".." else { throw ControlError.badRequest("`newName` cannot be '.' or '..'.") }
        guard name.utf8.count <= 255 else { throw ControlError.badRequest("`newName` is longer than 255 bytes.") }
        return name
    }
}

// MARK: - Server

final class ControlServer {
    static let shared = ControlServer()

    static let enabledDefaultsKey = "mcpControlEnabled"
    /// Optional fixed port; 0 (default) lets the system pick a free one.
    static let portDefaultsKey = "mcpControlPort"
    nonisolated static let apiVersion = 1

    private static let maxHeaderBytes = 16 * 1024
    private static let maxBodyBytes = 64 * 1024

    private var listener: NWListener?
    private var token = ""
    private(set) var port: UInt16?

    private init() {}

    static var isEnabled: Bool {
        UserDefaults.standard.bool(forKey: enabledDefaultsKey)
    }

    static var discoveryFileURL: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return base.appendingPathComponent("AndroidFileSync", isDirectory: true)
            .appendingPathComponent("mcp-control.json")
    }

    /// Starts or stops the server to match the user preference.
    func applyPreference() {
        if Self.isEnabled { start() } else { stop() }
    }

    func start() {
        guard listener == nil else { return }
        token = Self.makeToken()

        let requestedPort = UInt16(clamping: max(0, UserDefaults.standard.integer(forKey: Self.portDefaultsKey)))
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback),
                                                     port: NWEndpoint.Port(rawValue: requestedPort) ?? .any)
        do {
            let listener = try NWListener(using: parameters)
            listener.stateUpdateHandler = { [weak self] state in
                MainActor.assumeIsolated { self?.handleListenerState(state) }
            }
            listener.newConnectionHandler = { [weak self] connection in
                MainActor.assumeIsolated { self?.accept(connection) }
            }
            self.listener = listener
            listener.start(queue: .main)
        } catch {
            AppLogger.log("❌ [MCPControl] Could not create listener: \(error)", level: .error)
            listener = nil
        }
    }

    func stop() {
        listener?.cancel()
        listener = nil
        port = nil
        token = ""
        try? FileManager.default.removeItem(at: Self.discoveryFileURL)
    }

    private func handleListenerState(_ state: NWListener.State) {
        switch state {
        case .ready:
            guard let port = listener?.port?.rawValue else { return }
            self.port = port
            writeDiscoveryFile(port: port)
            AppLogger.log("🤖 [MCPControl] Listening on 127.0.0.1:\(port)")
        case .failed(let error):
            AppLogger.log("❌ [MCPControl] Listener failed: \(error)", level: .error)
            stop()
        default:
            break
        }
    }

    private func writeDiscoveryFile(port: UInt16) {
        let url = Self.discoveryFileURL
        let fm = FileManager.default
        do {
            try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
                                   attributes: [.posixPermissions: 0o700])
            let payload: [String: Any] = [
                "url": "http://127.0.0.1:\(port)",
                "port": Int(port),
                "token": token,
                "pid": Int(ProcessInfo.processInfo.processIdentifier),
                "apiVersion": Self.apiVersion,
                "appVersion": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "unknown",
            ]
            let data = try JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys])
            // Remove first so the file is always (re)created with 0600, never briefly world-readable.
            try? fm.removeItem(at: url)
            guard fm.createFile(atPath: url.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
                throw CocoaError(.fileWriteUnknown)
            }
        } catch {
            AppLogger.log("❌ [MCPControl] Could not write discovery file: \(error)", level: .error)
        }
    }

    private static func makeToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        if SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) != errSecSuccess {
            return UUID().uuidString + UUID().uuidString
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    // MARK: Connection handling

    private func accept(_ connection: NWConnection) {
        connection.start(queue: .main)
        receive(on: connection, buffer: Data())
    }

    private func receive(on connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, isComplete, error in
            MainActor.assumeIsolated {
                guard let self else { connection.cancel(); return }
                var buffer = buffer
                if let data { buffer.append(data) }

                switch ControlHTTPRequest.parse(buffer, maxHeaderBytes: Self.maxHeaderBytes, maxBodyBytes: Self.maxBodyBytes) {
                case .complete(let request):
                    Task { @MainActor in
                        let response = await self.handle(request)
                        self.send(response, on: connection)
                    }
                case .incomplete where error == nil && !isComplete:
                    self.receive(on: connection, buffer: buffer)
                case .incomplete:
                    connection.cancel()
                case .invalid(let controlError):
                    self.send(.error(controlError), on: connection)
                }
            }
        }
    }

    private func send(_ response: ControlHTTPResponse, on connection: NWConnection) {
        connection.send(content: response.serialized(), completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    // MARK: Routing

    private func handle(_ request: ControlHTTPRequest) async -> ControlHTTPResponse {
        if request.headers["origin"] != nil { return .error(.forbiddenOrigin) }
        guard Self.constantTimeEquals(request.bearerToken ?? "", token), !token.isEmpty else {
            return .error(.unauthorized)
        }

        do {
            switch request.path {
            case "/v1/status":
                guard request.method == "GET" else { throw ControlError.methodNotAllowed }
                return try .json(status())
            case "/v1/rename":
                guard request.method == "POST" else { throw ControlError.methodNotAllowed }
                return try await rename(request)
            default:
                throw ControlError.notFound
            }
        } catch let error as ControlError {
            return .error(error)
        } catch {
            return .error(ControlError(httpStatus: 500, code: "internal", message: error.localizedDescription))
        }
    }

    private nonisolated struct StatusResponse: Encodable {
        let ok = true
        let apiVersion = ControlServer.apiVersion
        let appVersion: String
        let ready: Bool
        let device: AppControlBridge.Status?
    }

    private func status() -> StatusResponse {
        let device = AppControlBridge.shared.statusProvider?()
        return StatusResponse(
            appVersion: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "unknown",
            ready: device != nil,
            device: device
        )
    }

    private nonisolated struct RenameRequest: Decodable {
        let path: String?
        let newName: String?
    }

    private nonisolated struct RenameResponse: Encodable {
        let ok = true
        let oldPath: String
        let newPath: String
    }

    private func rename(_ request: ControlHTTPRequest) async throws -> ControlHTTPResponse {
        let body: RenameRequest
        do {
            body = try JSONDecoder().decode(RenameRequest.self, from: request.body)
        } catch {
            throw ControlError.badRequest("Body must be JSON: {\"path\": \"/sdcard/...\", \"newName\": \"...\"}.")
        }
        let path = try ControlValidation.devicePath(body.path)
        let newName = try ControlValidation.fileName(body.newName)

        guard let handler = AppControlBridge.shared.renameHandler else { throw ControlError.unavailable }
        AppLogger.log("🤖 [MCPControl] rename \(path) → \(newName)")
        do {
            let newPath = try await handler(path, newName)
            return try .json(RenameResponse(oldPath: path, newPath: newPath))
        } catch let error as ControlError {
            throw error
        } catch {
            let nsError = error as NSError
            // FileActionManager uses domain "Rename": 1 = empty name, 2 = target exists.
            if nsError.domain == "Rename" && nsError.code == 2 {
                throw ControlError(httpStatus: 409, code: "already_exists", message: nsError.localizedDescription)
            }
            throw ControlError(httpStatus: 422, code: "rename_failed", message: nsError.localizedDescription)
        }
    }

    private static func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8), b = Array(rhs.utf8)
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<a.count { diff |= a[i] ^ b[i] }
        return diff == 0
    }
}

// MARK: - Minimal HTTP/1.1

nonisolated struct ControlHTTPRequest {
    let method: String
    let path: String
    let headers: [String: String]   // lower-cased names
    let body: Data

    var bearerToken: String? {
        guard let value = headers["authorization"] else { return nil }
        let prefix = "bearer "
        guard value.lowercased().hasPrefix(prefix) else { return nil }
        return String(value.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
    }

    enum ParseResult {
        case incomplete
        case complete(ControlHTTPRequest)
        case invalid(ControlError)
    }

    static func parse(_ data: Data, maxHeaderBytes: Int, maxBodyBytes: Int) -> ParseResult {
        let separator = Data("\r\n\r\n".utf8)
        guard let headerEnd = data.range(of: separator) else {
            return data.count > maxHeaderBytes ? .invalid(.tooLarge) : .incomplete
        }
        guard headerEnd.lowerBound <= maxHeaderBytes,
              let head = String(data: data[data.startIndex..<headerEnd.lowerBound], encoding: .utf8) else {
            return .invalid(.badRequest("Malformed request head."))
        }

        var lines = head.components(separatedBy: "\r\n")
        let requestLine = lines.removeFirst().split(separator: " ")
        guard requestLine.count == 3 else { return .invalid(.badRequest("Malformed request line.")) }

        var headers: [String: String] = [:]
        for line in lines {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            headers[name] = value
        }

        let contentLength = Int(headers["content-length"] ?? "0") ?? -1
        guard contentLength >= 0 else { return .invalid(.badRequest("Invalid Content-Length.")) }
        guard contentLength <= maxBodyBytes else { return .invalid(.tooLarge) }

        let bodyStart = headerEnd.upperBound
        guard data.count - (bodyStart - data.startIndex) >= contentLength else { return .incomplete }
        let body = data[bodyStart..<(bodyStart + contentLength)]

        let target = String(requestLine[1])
        let path = target.split(separator: "?", maxSplits: 1).first.map(String.init) ?? target
        return .complete(ControlHTTPRequest(method: String(requestLine[0]).uppercased(), path: path,
                                     headers: headers, body: Data(body)))
    }
}

nonisolated struct ControlHTTPResponse {
    let status: Int
    let body: Data

    static func json<T: Encodable>(_ value: T, status: Int = 200) throws -> ControlHTTPResponse {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return ControlHTTPResponse(status: status, body: try encoder.encode(value))
    }

    static func error(_ error: ControlError) -> ControlHTTPResponse {
        let payload: [String: Any] = ["ok": false, "error": ["code": error.code, "message": error.message]]
        let data = (try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])) ?? Data()
        return ControlHTTPResponse(status: error.httpStatus, body: data)
    }

    func serialized() -> Data {
        let reason: String
        switch status {
        case 200: reason = "OK"
        case 400: reason = "Bad Request"
        case 401: reason = "Unauthorized"
        case 403: reason = "Forbidden"
        case 404: reason = "Not Found"
        case 405: reason = "Method Not Allowed"
        case 409: reason = "Conflict"
        case 413: reason = "Payload Too Large"
        case 422: reason = "Unprocessable Entity"
        case 503: reason = "Service Unavailable"
        default: reason = "Internal Server Error"
        }
        var head = "HTTP/1.1 \(status) \(reason)\r\n"
        head += "Content-Type: application/json; charset=utf-8\r\n"
        head += "Content-Length: \(body.count)\r\n"
        head += "Cache-Control: no-store\r\n"
        head += "Connection: close\r\n\r\n"
        return Data(head.utf8) + body
    }
}
