import Foundation
import Network
import CryptoKit
import Combine
import ImageIO
import UniformTypeIdentifiers

/// 纯原生 Swift 实现的高性能本地 HTTP 服务器（基于 Network.framework，0 外部第三方依赖）
/// 专为解决 iOS WKWebView 运行 RPG Maker MV/MZ 时的 CORS 跨域、静态资源极速秒开、
/// 音频流式读取 (HTTP 206 Partial Content) 以及批量存档极速打通 (GET /_emu/saves, PUT/DELETE)
final class LocalGameServer: ObservableObject {
    static let shared = LocalGameServer()
    
    private var startupGeneration = UUID()
    private var listener: NWListener?
    private var rootDirectoryURL: URL?
    private var persistentSaveDirectory: URL?
    private var mirrorSavesToSource = false
    // The bookmark belongs to the folder picked by the user, which can be above www.
    // Keep a separate access count until the last queued mirror using it finishes.
    private final class FolderAccess {
        let url: URL
        init?(_ url: URL) {
            guard url.startAccessingSecurityScopedResource() else { return nil }
            self.url = url
        }
        deinit { url.stopAccessingSecurityScopedResource() }
    }
    private var mirrorAccess: FolderAccess?
    private var sessionID = UUID()
    private var connections: [ObjectIdentifier: NWConnection] = [:]
    // 使用高速串行队列（遵循 Apple Network.framework 对单连接串行化的严格要求，杜绝死锁与丢包）
    private let queue = DispatchQueue(label: "com.emu.localserver", qos: .userInteractive)
    // 串行后台队列：负责将外部游戏存档镜像写回游戏源目录，保证写序一致且不阻塞 HTTP 响应
    private let mirrorQueue = DispatchQueue(label: "com.emu.savemirror", qos: .utility)
    // Provider coordination/materialization must not block HTTP acceptance or saves.
    private let resourceQueue: OperationQueue = {
        let queue = OperationQueue()
        queue.name = "com.emu.resource.prepare"
        queue.qualityOfService = .userInitiated
        queue.maxConcurrentOperationCount = 4
        return queue
    }()
    
    // 路径大小写匹配内存高速缓存（大幅减少 APFS 磁盘目录遍历开销）
    private var resolvedPathCache = [String: URL]()
    private var sharedRootURL: URL?
    private var encryptionKeyBytes: [UInt8]?
    private let cacheLock = NSLock()
    
    @Published private(set) var isRunning: Bool = false
    @Published private(set) var port: UInt16 = 8080
    @Published private(set) var lastError: String?
    
    private init() {}
    
    /// Prepare external files off the UI thread, then publish listener state on main.
    func start(serving directoryURL: URL, saveDirectory: URL? = nil, mirrorSavesToSource: Bool = false,
               securityScopedFolder: URL? = nil,
               completion: @escaping (Result<Void, Error>) -> Void) {
        stop()
        lastError = nil
        let generation = startupGeneration
        let access = mirrorSavesToSource ? securityScopedFolder.flatMap { FolderAccess($0) } : nil
        GameLogManager.shared.reset()
        GameLogManager.shared.log("正在准备本地环境与资源索引...")
        queue.async {
            let result = Result<Void, Error> {
                self.rootDirectoryURL = directoryURL
                self.mirrorSavesToSource = (saveDirectory != nil) && mirrorSavesToSource
                self.mirrorAccess = access
                let encKey = self.loadEncryptionKey(root: directoryURL)
                self.cacheLock.lock()
                self.sharedRootURL = directoryURL
                self.encryptionKeyBytes = encKey
                self.cacheLock.unlock()
                if let destination = saveDirectory {
                    let fm = FileManager.default
                    try fm.createDirectory(at: destination, withIntermediateDirectories: true)
                    let marker = destination.appendingPathComponent(".imported")
                    if !fm.fileExists(atPath: marker.path) {
                        // Read and write one file at a time; never retain every save body.
                        for name in try self.readSavesMeta().keys {
                            guard let source = self.saveURL(path: "/save/" + name) else {
                                throw CocoaError(.fileReadNoPermission)
                            }
                            let target = destination.appendingPathComponent(name)
                            if !fm.fileExists(atPath: target.path) {
                                try self.coordinatedRead(source).write(to: target, options: .atomic)
                            }
                        }
                        try Data("1".utf8).write(to: marker, options: .atomic)
                    }
                    self.persistentSaveDirectory = destination
                    if self.mirrorSavesToSource {
                        self.retryPendingMirrors(in: destination, root: directoryURL)
                    }
                }
            }
            DispatchQueue.main.async {
                guard self.startupGeneration == generation else {
                    completion(.failure(URLError(.cancelled)))
                    return
                }
                do {
                    try result.get()
                    if saveDirectory != nil {
                        GameLogManager.shared.log(mirrorSavesToSource
                            ? "存档写回已开启，目标：\(directoryURL.lastPathComponent)/save"
                            : "外部游戏存档已使用 App 内独立目录，原游戏文件保持不变")
                    }
                    try self.startListener(preferredPort: 8080)
                    completion(.success(()))
                } catch {
                    self.lastError = error.localizedDescription
                    completion(.failure(error))
                }
            }
        }
    }

    private func startListener(preferredPort: UInt16?) throws {
        let tcpOptions = NWProtocolTCP.Options()
        tcpOptions.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcpOptions)
        params.allowLocalEndpointReuse = true
        
        let portToUse: NWEndpoint.Port? = preferredPort.flatMap { NWEndpoint.Port(rawValue: $0) }
        let listener: NWListener
        if let p = portToUse {
            listener = try NWListener(using: params, on: p)
        } else {
            listener = try NWListener(using: params, on: .any)
        }
        
        listener.stateUpdateHandler = { [weak self, weak listener] state in
            DispatchQueue.main.async {
                guard let self = self, let listener = listener, self.listener === listener else { return }
                switch state {
                case .ready:
                    if let realPort = listener.port?.rawValue {
                        self.port = realPort
                    }
                    self.isRunning = true
                    GameLogManager.shared.log("本地流媒体服务已就绪: 端口 \(self.port)", level: .success)
                case .failed(let error):
                    if preferredPort != nil {
                        GameLogManager.shared.log("端口 8080 暂不可用 (\(error.localizedDescription))，正在自适应空闲端口...", level: .warning)
                        self.listener?.cancel()
                        self.listener = nil
                        do {
                            try self.startListener(preferredPort: nil)
                        } catch {
                            GameLogManager.shared.log("切换备用端口失败: \(error.localizedDescription)", level: .error)
                            self.lastError = error.localizedDescription
                            self.isRunning = false
                        }
                    } else {
                        GameLogManager.shared.log("本地服务启动失败: \(error.localizedDescription)", level: .error)
                        self.lastError = error.localizedDescription
                        self.isRunning = false
                    }
                case .cancelled:
                    self.isRunning = false
                default:
                    break
                }
            }
        }
        
        let session = queue.sync { sessionID }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self = self, self.sessionID == session else {
                connection.cancel()
                return
            }
            self.handleConnection(connection)
        }
        
        self.listener = listener
        listener.start(queue: queue)
    }
    
    func stop() {
        startupGeneration = UUID()
        resourceQueue.cancelAllOperations()
        listener?.cancel()
        listener = nil
        isRunning = false
        queue.async {
            self.sessionID = UUID()
            self.rootDirectoryURL = nil
            self.persistentSaveDirectory = nil
            self.mirrorSavesToSource = false
            self.mirrorAccess = nil
            for connection in self.connections.values { connection.cancel() }
            self.connections.removeAll()
        }
        cacheLock.lock()
        resolvedPathCache.removeAll()
        sharedRootURL = nil
        encryptionKeyBytes = nil
        cacheLock.unlock()
    }
    
    // MARK: - 连接接入与 HTTP 请求解析
    private func handleConnection(_ connection: NWConnection) {
        let key = ObjectIdentifier(connection)
        connections[key] = connection
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            if case .cancelled = state { self?.connections.removeValue(forKey: key) }
            if case .failed = state {
                self?.connections.removeValue(forKey: key)
                connection?.cancel()
            }
        }
        connection.start(queue: queue)
        readHTTPRequest(connection: connection, accumulatedData: Data())
    }
    
    private struct ParsedRequest {
        let method: String
        let path: String
        let headers: [String: String]
        let body: Data
    }
    
    private func readHTTPRequest(connection: NWConnection, accumulatedData: Data) {
        var currentData = accumulatedData
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] chunk, _, isComplete, error in
            guard let self = self else {
                connection.cancel()
                return
            }
            if let chunk = chunk, !chunk.isEmpty {
                currentData.append(chunk)
            }
            
            // 查找 HTTP 头部结束符 "\r\n\r\n"
            let delimiter = Data("\r\n\r\n".utf8)
            if let delimiterRange = currentData.range(of: delimiter) {
                let headerData = currentData.subdata(in: 0..<delimiterRange.lowerBound)
                let bodyData = currentData.subdata(in: delimiterRange.upperBound..<currentData.count)
                
                guard let headerString = String(data: headerData, encoding: .utf8) else {
                    connection.cancel()
                    return
                }
                
                let lines = headerString.components(separatedBy: "\r\n")
                guard let firstLine = lines.first else {
                    connection.cancel()
                    return
                }
                
                let parts = firstLine.components(separatedBy: " ")
                guard parts.count >= 2 else {
                    connection.cancel()
                    return
                }
                
                let method = parts[0].uppercased()
                var requestPath = parts[1]
                if let queryIndex = requestPath.firstIndex(of: "?") {
                    requestPath = String(requestPath[..<queryIndex])
                }
                if requestPath == "/" {
                    requestPath = "/index.html"
                }
                let decodedPath = requestPath.removingPercentEncoding ?? requestPath
                
                var headers: [String: String] = [:]
                for line in lines.dropFirst() {
                    if let colonIndex = line.firstIndex(of: ":") {
                        let key = line[..<colonIndex].trimmingCharacters(in: .whitespaces).lowercased()
                        let val = line[line.index(after: colonIndex)...].trimmingCharacters(in: .whitespaces)
                        headers[key] = val
                    }
                }
                
                // 校验 Content-Length 是否已完整接收 Body
                guard headers["transfer-encoding"] == nil,
                      let expectedContentLength = Int(headers["content-length"] ?? "0"),
                      expectedContentLength >= 0 else {
                    self.sendResponse(connection: connection, statusCode: 400, headers: [:], body: Data("Unsupported request framing".utf8))
                    return
                }
                if bodyData.count < expectedContentLength {
                    if isComplete || error != nil {
                        self.sendResponse(connection: connection, statusCode: 400, headers: [:], body: Data("Incomplete request body".utf8))
                    } else {
                        self.readHTTPRequest(connection: connection, accumulatedData: currentData)
                    }
                    return
                }
                
                let request = ParsedRequest(method: method, path: decodedPath, headers: headers, body: Data(bodyData.prefix(expectedContentLength)))
                self.dispatchRequest(request, connection: connection)
            } else if isComplete || error != nil {
                connection.cancel()
            } else {
                self.readHTTPRequest(connection: connection, accumulatedData: currentData)
            }
        }
    }
    
    // MARK: - 请求分发
    private func dispatchRequest(_ req: ParsedRequest, connection: NWConnection) {
        if ["PUT", "POST", "DELETE"].contains(req.method),
           req.headers["x-emu-session"] != sessionID.uuidString {
            sendResponse(connection: connection, statusCode: 409, headers: [:], body: Data("Game session changed".utf8))
            return
        }
        // 跨域预检请求 OPTIONS
        if req.method == "OPTIONS" {
            let corsHeaders = [
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Max-Age": "86400",
                "Content-Length": "0"
            ]
            sendResponse(connection: connection, statusCode: 200, headers: corsHeaders, body: Data())
            return
        }
        
        // 批量存档秒开接口：一次性返回 save 目录下所有存档内容供 JS 缓存预热，彻底杜绝读档同步 XHR 挂死
        if req.path == "/_emu/saves" {
            GameLogManager.shared.log("💾 预读存档索引 (GET /_emu/saves)", level: .server)
            handleListSaves(connection: connection)
            return
        }
        
        // 虚拟内置资源：OGG 软解脚本
        if req.path == "/_emu/stbvorbis.js" {
            let scriptData = Data(EmuScriptAssets.stbvorbisScript.utf8)
            let headers = [
                "Content-Type": "application/javascript; charset=utf-8",
                "Content-Length": "\(scriptData.count)",
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "no-cache"
            ]
            sendResponse(connection: connection, statusCode: 200, headers: headers, body: scriptData)
            return
        }
        
        // 存档写入请求 PUT / POST
        if req.method == "PUT" || req.method == "POST" {
            handleSaveWrite(path: req.path, body: req.body, connection: connection)
            return
        }
        
        // 存档删除请求 DELETE
        if req.method == "DELETE" {
            handleSaveDelete(path: req.path, connection: connection)
            return
        }
        
        // 文件读取请求 GET / HEAD
        if req.method == "GET" || req.method == "HEAD" {
            guard let root = rootDirectoryURL else {
                sendResponse(connection: connection, statusCode: 500, headers: [:], body: Data())
                return
            }
            let saves = persistentSaveDirectory
            let session = sessionID
            if req.path.lowercased().hasPrefix("/save/") {
                serveFile(at: req.path, method: req.method, requestHeaders: req.headers,
                          connection: connection, root: root, saveDirectory: saves, session: session)
            } else {
                resourceQueue.addOperation {
                    self.serveFile(at: req.path, method: req.method, requestHeaders: req.headers,
                                   connection: connection, root: root, saveDirectory: saves, session: session)
                }
            }
            return
        }
        
        sendResponse(connection: connection, statusCode: 405, headers: [:], body: Data("Method Not Allowed".utf8))
    }
    
    // Save bootstrap is read on the same queue as HTTP mutations, before navigation.
    func loadBootstrap(completion: @escaping (Result<Data, Error>) -> Void) {
        queue.async {
            let result = Result<Data, Error> {
                guard let root = self.rootDirectoryURL else { throw CocoaError(.fileNoSuchFile) }
                let namespace = SHA256.hash(data: Data(root.standardizedFileURL.path.utf8))
                    .map { String(format: "%02x", $0) }.joined()
                var gameTitle = ""
                if let systemURL = self.resolveCaseInsensitiveFile(root: root, relativePath: "data/System.json"),
                   self.contained(systemURL, in: root), let systemData = try? Data(contentsOf: systemURL),
                   let system = (try? JSONSerialization.jsonObject(with: systemData)) as? [String: Any] {
                    gameTitle = system["gameTitle"] as? String ?? ""
                }
                let meta = try self.readSavesMeta()
                let startup = self.readStartupSaves(meta)
                return try JSONSerialization.data(withJSONObject: [
                    "namespace": namespace,
                    "session": self.sessionID.uuidString,
                    "gameTitle": gameTitle,
                    "savesMeta": meta,
                    // A bounded snapshot makes small MV plugin/config reads purely
                    // synchronous in memory, before any game asset requests exist.
                    "startupSaves": startup
                ])
            }
            DispatchQueue.main.async { completion(result) }
        }
    }

    private func readStartupSaves(_ meta: [String: [String: Any]]) -> [String: String] {
        let maxFileBytes = 256 * 1024
        let maxTotalBytes = 1024 * 1024
        var used = 0
        var result: [String: String] = [:]
        // Config/global/plugin data take precedence over save slots and backups.
        let names = meta.keys.sorted {
            func rank(_ name: String) -> Int {
                if name.hasSuffix(".bak") { return 2 }
                if name.range(of: "^file[0-9]+\\.rpgsave$", options: .regularExpression) != nil { return 1 }
                return 0
            }
            return rank($0) == rank($1) ? $0 < $1 : rank($0) < rank($1)
        }
        for name in names where name.hasSuffix(".rpgsave") || name.hasSuffix(".rpgsave.bak") {
            let size = (meta[name]?["size"] as? NSNumber)?.intValue ?? 0
            guard size <= maxFileBytes, used + size <= maxTotalBytes,
                  let url = saveURL(path: "/save/" + name) else { continue }
            do {
                let data = try coordinatedRead(url)
                guard data.count <= maxFileBytes, used + data.count <= maxTotalBytes,
                      let text = String(data: data, encoding: .utf8) else { continue }
                result[name] = text
                used += data.count
            } catch {
                GameLogManager.shared.log("启动存档缓存跳过 \(name): \(error.localizedDescription)", level: .warning)
            }
        }
        GameLogManager.shared.log("启动存档缓存已准备: \(result.count) 个文件，\(used) 字节（上限 1 MiB）")
        return result
    }

    private func isSaveName(_ name: String) -> Bool {
        let lower = name.lowercased()
        return !name.contains("/") && !name.contains("\\") &&
            [".rpgsave", ".rpgsave.bak", ".rmmzsave", ".rmmzsave_"].contains { lower.hasSuffix($0) }
    }

    private func fullyResolvedURL(_ url: URL, root: URL) -> URL {
        var current = url.standardizedFileURL
        let fm = FileManager.default
        let rootPath = root.standardizedFileURL.path
        let basePath = root.resolvingSymlinksInPath().standardizedFileURL.path
        var hops = 0

        while hops < 16 {
            if let dest = try? fm.destinationOfSymbolicLink(atPath: current.path) {
                hops += 1
                let parent = current.deletingLastPathComponent()
                current = dest.hasPrefix("/")
                    ? URL(fileURLWithPath: dest).standardizedFileURL
                    : URL(fileURLWithPath: dest, relativeTo: parent).standardizedFileURL
                continue
            }

            var ancestor = current.deletingLastPathComponent()
            var suffixComponents: [String] = [current.lastPathComponent]
            var foundSymlink = false

            while ancestor.path != "/" && !ancestor.path.isEmpty && ancestor.path != rootPath && ancestor.path != basePath {
                if let dest = try? fm.destinationOfSymbolicLink(atPath: ancestor.path) {
                    hops += 1
                    let parent = ancestor.deletingLastPathComponent()
                    let target = dest.hasPrefix("/")
                        ? URL(fileURLWithPath: dest).standardizedFileURL
                        : URL(fileURLWithPath: dest, relativeTo: parent).standardizedFileURL
                    var rebuilt = target
                    for comp in suffixComponents {
                        rebuilt = rebuilt.appendingPathComponent(comp)
                    }
                    current = rebuilt.standardizedFileURL
                    foundSymlink = true
                    break
                }
                suffixComponents.insert(ancestor.lastPathComponent, at: 0)
                ancestor = ancestor.deletingLastPathComponent()
            }

            if !foundSymlink {
                break
            }
        }

        var existing = current
        var nonExistentSuffix: [String] = []
        while !fm.fileExists(atPath: existing.path) && existing.path != "/" {
            nonExistentSuffix.insert(existing.lastPathComponent, at: 0)
            existing = existing.deletingLastPathComponent()
        }

        var resolved = existing.resolvingSymlinksInPath().standardizedFileURL
        for comp in nonExistentSuffix {
            resolved = resolved.appendingPathComponent(comp).standardizedFileURL
        }
        return resolved
    }

    private func contained(_ url: URL, in root: URL) -> Bool {
        let base = root.resolvingSymlinksInPath().standardizedFileURL.path
        let resolvedPath = fullyResolvedURL(url, root: root).path
        if base == "/" { return true }
        return resolvedPath == base || resolvedPath.hasPrefix(base + "/")
    }

    // File providers can materialize/download a document during coordinated access.
    // Always read the coordinator's URL, which may differ from the requested URL.
    private func coordinatedRead(_ url: URL) throws -> Data {
        var coordinationError: NSError?
        var result: Result<Data, Error>?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { readableURL in
            result = Result { try Data(contentsOf: readableURL, options: .mappedIfSafe) }
        }
        if let error = coordinationError { throw error }
        guard let result = result else { throw CocoaError(.fileReadUnknown) }
        return try result.get()
    }

    // Opening under coordination lets a provider materialize the file. Keep the
    // descriptor (rather than the path) for the response, including atomic replacements.
    private final class ResourceFile {
        let handle: FileHandle
        let size: Int
        let modified: TimeInterval
        init(url: URL) throws {
            handle = try FileHandle(forReadingFrom: url)
            do {
                size = Int(try handle.seekToEnd())
                try handle.seek(toOffset: 0)
                modified = (try url.resourceValues(forKeys: [.contentModificationDateKey]))
                    .contentModificationDate?.timeIntervalSince1970 ?? 0
            } catch {
                try? handle.close()
                throw error
            }
        }
        deinit { try? handle.close() }
    }

    private func coordinatedOpen(_ url: URL) throws -> ResourceFile {
        var coordinationError: NSError?
        var result: Result<ResourceFile, Error>?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { readableURL in
            result = Result { try ResourceFile(url: readableURL) }
        }
        if let error = coordinationError { throw error }
        guard let result else { throw CocoaError(.fileReadUnknown) }
        return try result.get()
    }

    /// 存档元信息：文件名(小写)→["size": 字节数]，供 JS 按需拉取正文。
    /// 目录解析与 readSaves()/saveURL() 保持一致（含外部独立存档目录）。
    private func readSavesMeta() throws -> [String: [String: Any]] {
        guard let root = rootDirectoryURL else { throw CocoaError(.fileNoSuchFile) }
        let directory = persistentSaveDirectory ?? resolveCaseInsensitiveFile(root: root, relativePath: "save") ?? root.appendingPathComponent("save")
        let saveRoot = persistentSaveDirectory ?? root
        guard contained(directory, in: saveRoot) else { throw CocoaError(.fileReadNoPermission) }
        guard FileManager.default.fileExists(atPath: directory.path) else { return [:] }
        var meta: [String: [String: Any]] = [:]
        for file in try FileManager.default.contentsOfDirectory(atPath: directory.path) where isSaveName(file) {
            let url = directory.appendingPathComponent(file)
            guard contained(url, in: saveRoot) else { throw CocoaError(.fileReadNoPermission) }
            let key = file.lowercased()
            guard meta[key] == nil else {
                throw NSError(domain: "Emu.Save", code: 1, userInfo: [NSLocalizedDescriptionKey: "存档文件名大小写冲突: \(file)"])
            }
            let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.intValue ?? 0
            meta[key] = ["size": size]
        }
        return meta
    }

    private func readSaves() throws -> [String: String] {
        guard let root = rootDirectoryURL else { throw CocoaError(.fileNoSuchFile) }
        let directory = persistentSaveDirectory ?? resolveCaseInsensitiveFile(root: root, relativePath: "save") ?? root.appendingPathComponent("save")
        let saveRoot = persistentSaveDirectory ?? root
        guard contained(directory, in: saveRoot) else { throw CocoaError(.fileReadNoPermission) }
        guard FileManager.default.fileExists(atPath: directory.path) else { return [:] }
        var saves: [String: String] = [:]
        for file in try FileManager.default.contentsOfDirectory(atPath: directory.path) where isSaveName(file) {
            let url = directory.appendingPathComponent(file)
            guard contained(url, in: saveRoot) else { throw CocoaError(.fileReadNoPermission) }
            // Do not turn unreadable saves into a successful empty snapshot.
            let key = file.lowercased()
            guard saves[key] == nil else {
                throw NSError(domain: "Emu.Save", code: 1, userInfo: [NSLocalizedDescriptionKey: "存档文件名大小写冲突: \(file)"])
            }
            let data = try coordinatedRead(url)
            guard let text = String(data: data, encoding: .utf8) else { throw CocoaError(.fileReadInapplicableStringEncoding) }
            saves[key] = text
        }
        return saves
    }

    private func handleListSaves(connection: NWConnection) {
        do {
            let data = try JSONSerialization.data(withJSONObject: readSaves())
            sendResponse(connection: connection, statusCode: 200, headers: ["Content-Type": "application/json; charset=utf-8"], body: data)
        } catch {
            GameLogManager.shared.log("读取存档失败: \(error.localizedDescription)", level: .error)
            sendResponse(connection: connection, statusCode: 500, headers: [:], body: Data("Save read failed".utf8))
        }
    }

    private func saveURL(path: String) -> URL? {
        guard let root = rootDirectoryURL else { return nil }
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0].isEmpty, parts[1] == "save", isSaveName(String(parts[2])) else { return nil }
        let directory = persistentSaveDirectory ?? resolveCaseInsensitiveFile(root: root, relativePath: "save") ?? root.appendingPathComponent("save")
        let url = resolveCaseInsensitiveFile(root: directory, relativePath: String(parts[2])) ?? directory.appendingPathComponent(String(parts[2]))
        return contained(url, in: persistentSaveDirectory ?? root) ? url : nil
    }

    private func isMirroredSave(_ name: String) -> Bool {
        isSaveName(name) && !name.lowercased().hasSuffix(".bak")
    }

    private func retryPendingMirrors(in saves: URL, root: URL) {
        let pending = saves.appendingPathComponent(".pending-source", isDirectory: true)
        do {
            for marker in try FileManager.default.contentsOfDirectory(at: pending, includingPropertiesForKeys: nil)
                where isMirroredSave(marker.lastPathComponent) {
                let name = marker.lastPathComponent
                do {
                    guard let local = saveURL(path: "/save/" + name) else { throw CocoaError(.fileReadNoPermission) }
                    let token = try String(contentsOf: marker, encoding: .utf8)
                    scheduleMirror(marker: marker, token: token, local: local, root: root)
                } catch {
                    GameLogManager.shared.log("读取待写回记录失败：\(name)（\(error.localizedDescription)）", level: .warning)
                }
            }
        } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
            // No outstanding writes.
        } catch {
            GameLogManager.shared.log("读取待写回存档失败：\(error.localizedDescription)", level: .warning)
        }
    }

    // Called on the server queue, before acknowledging the private save to JS.
    // Only the filename, operation and revision are journalled; the private file holds the bytes.
    private func recordMirror(local: URL, deleting: Bool) throws {
        guard let saves = persistentSaveDirectory, let root = rootDirectoryURL,
              isMirroredSave(local.lastPathComponent) else { return }
        let pending = saves.appendingPathComponent(".pending-source", isDirectory: true)
        let marker = pending.appendingPathComponent(local.lastPathComponent.lowercased())
        guard mirrorSavesToSource else {
            // A private-only change supersedes an older failed mirror for this slot.
            if FileManager.default.fileExists(atPath: marker.path) { try FileManager.default.removeItem(at: marker) }
            return
        }
        try FileManager.default.createDirectory(at: pending, withIntermediateDirectories: true)
        let token = (deleting ? "delete " : "write ") + UUID().uuidString
        try Data(token.utf8).write(to: marker, options: .atomic)
        scheduleMirror(marker: marker, token: token, local: local, root: root)
    }

    private func scheduleMirror(marker: URL, token: String, local: URL, root: URL) {
        let access = mirrorAccess
        mirrorQueue.async {
            defer { withExtendedLifetime(access) {} }
            func isCurrent() throws -> Bool {
                do { return try String(contentsOf: marker, encoding: .utf8) == token }
                catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
                    return false
                }
            }
            do {
                let deleting = token.hasPrefix("delete ")
                guard deleting || token.hasPrefix("write ") else { throw CocoaError(.fileReadCorruptFile) }
                // A later write/delete can supersede this one before the provider is ready.
                // Snapshot the private bytes and revision together on the save queue.
                let snapshot: (current: Bool, data: Data?) = try self.queue.sync {
                    guard try isCurrent() else { return (false, nil) }
                    let bytes = deleting ? nil : try Data(contentsOf: local)
                    return (true, bytes)
                }
                guard snapshot.current else { return }
                let path = try self.writeSourceSave(named: local.lastPathComponent, data: snapshot.data, root: root)
                try self.queue.sync {
                    guard try isCurrent() else { return }
                    try FileManager.default.removeItem(at: marker)
                    if local.lastPathComponent.lowercased().hasPrefix("file") {
                        GameLogManager.shared.log((deleting ? "已从游戏目录删除存档：" : "存档已写回游戏目录：") + path, level: .success)
                    }
                }
            } catch {
                GameLogManager.shared.log("游戏目录写回失败，已保留待办，下次打开游戏重试：\(local.lastPathComponent)（\(error.localizedDescription)）", level: .warning)
            }
        }
    }

    private func writeSourceSave(named name: String, data: Data?, root: URL) throws -> String {
        let fm = FileManager.default
        // Coordinate an existing parent so providers can create both a new save folder
        // and the first slot. Resolve names again inside the accessor, using its URL.
        let existing = resolveCaseInsensitiveFile(root: root, relativePath: "save")
        let parent = existing ?? root
        guard contained(parent, in: root) else { throw CocoaError(.fileWriteNoPermission) }
        var coordinationError: NSError?
        var result: Result<String, Error>?
        NSFileCoordinator().coordinate(writingItemAt: parent, options: [], error: &coordinationError) { writable in
            result = Result {
                let folder: URL
                if existing != nil {
                    folder = writable
                } else {
                    folder = self.resolveCaseInsensitiveFile(root: writable, relativePath: "save")
                        ?? writable.appendingPathComponent("save", isDirectory: true)
                }
                guard self.contained(folder, in: writable) else { throw CocoaError(.fileWriteNoPermission) }
                if data != nil && !fm.fileExists(atPath: folder.path) {
                    try fm.createDirectory(at: folder, withIntermediateDirectories: false)
                }
                let entries: [String]
                do { entries = try fm.contentsOfDirectory(atPath: folder.path) }
                catch let error as NSError where data == nil && error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
                    return folder.lastPathComponent + "/" + name
                }
                let match = entries.first { $0.caseInsensitiveCompare(name) == .orderedSame }
                let file = folder.appendingPathComponent(match ?? name)
                guard self.contained(file, in: folder) else { throw CocoaError(.fileWriteNoPermission) }
                if let data {
                    try data.write(to: file, options: .atomic)
                } else if match != nil {
                    guard try file.resourceValues(forKeys: [.isDirectoryKey]).isDirectory != true else { throw CocoaError(.fileWriteNoPermission) }
                    try fm.removeItem(at: file)
                }
                return root.lastPathComponent + "/" + folder.lastPathComponent + "/" + file.lastPathComponent
            }
        }
        if let error = coordinationError { throw error }
        guard let result else { throw CocoaError(.fileWriteUnknown) }
        return try result.get()
    }

    private func handleSaveWrite(path: String, body: Data, connection: NWConnection) {
        guard let url = saveURL(path: path) else {
            sendResponse(connection: connection, statusCode: 403, headers: [:], body: Data("Invalid save path".utf8))
            return
        }
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try body.write(to: url, options: .atomic)
            try recordMirror(local: url, deleting: false)
            if persistentSaveDirectory == nil, let root = rootDirectoryURL,
               url.lastPathComponent.lowercased().hasPrefix("file"), isMirroredSave(url.lastPathComponent) {
                GameLogManager.shared.log("存档已写入游戏目录：\(root.lastPathComponent)\(path)", level: .success)
            }
            sendResponse(connection: connection, statusCode: 200, headers: [:], body: Data("OK".utf8))
        } catch {
            GameLogManager.shared.log("存档写入失败 \(path): \(error.localizedDescription)", level: .error)
            sendResponse(connection: connection, statusCode: 500, headers: [:], body: Data("Save write failed".utf8))
        }
    }

    private func handleSaveDelete(path: String, connection: NWConnection) {
        guard let url = saveURL(path: path) else {
            sendResponse(connection: connection, statusCode: 403, headers: [:], body: Data("Invalid save path".utf8))
            return
        }
        do {
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
            try recordMirror(local: url, deleting: true)
            sendResponse(connection: connection, statusCode: 200, headers: [:], body: Data("OK".utf8))
        } catch {
            GameLogManager.shared.log("存档删除失败 \(path): \(error.localizedDescription)", level: .error)
            sendResponse(connection: connection, statusCode: 500, headers: [:], body: Data("Save delete failed".utf8))
        }
    }

    // MARK: - 文件检索与分段响应 (HTTP 206 Partial Content)
    private func serveFile(at relativePath: String, method: String, requestHeaders: [String: String],
                           connection: NWConnection, root: URL, saveDirectory: URL?, session: UUID) {
        var rootURL = root
        
        var sanitizedPath = relativePath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if let directory = saveDirectory, sanitizedPath.hasPrefix("save/") {
            let name = String(sanitizedPath.dropFirst(5))
            guard isSaveName(name), !name.contains("/") else {
                sendResponse(connection: connection, statusCode: 403, headers: [:], body: Data())
                return
            }
            rootURL = directory
            sanitizedPath = name
        }
        var targetFileURL = rootURL.appendingPathComponent(sanitizedPath)
        
        // 1. 安全沙盒检查
        guard contained(targetFileURL, in: rootURL) else {
            sendResponse(connection: connection, statusCode: 403, headers: [:], body: Data("Forbidden".utf8))
            return
        }
        
        let fileManager = FileManager.default
        
        // 2. 文件若直接不存在，进行不区分大小写匹配（结合内存缓存加速）
        if !fileManager.fileExists(atPath: targetFileURL.path) {
            if let matched = resolveCaseInsensitiveFile(root: rootURL, relativePath: sanitizedPath) {
                targetFileURL = matched
            }
        }
        
        // 3. 音频智能回退：若请求 .m4a 找不到，尝试寻找同名 .ogg；反之亦然
        if !fileManager.fileExists(atPath: targetFileURL.path) {
            let ext = targetFileURL.pathExtension.lowercased()
            if ext == "m4a" {
                let oggPath = (sanitizedPath as NSString).deletingPathExtension + ".ogg"
                if let matched = resolveCaseInsensitiveFile(root: rootURL, relativePath: oggPath) {
                    targetFileURL = matched
                }
            } else if ext == "ogg" {
                let m4aPath = (sanitizedPath as NSString).deletingPathExtension + ".m4a"
                if let matched = resolveCaseInsensitiveFile(root: rootURL, relativePath: m4aPath) {
                    targetFileURL = matched
                }
            }
        }
        
        guard contained(targetFileURL, in: rootURL) else {
            sendResponse(connection: connection, statusCode: 403, headers: [:], body: Data("Forbidden".utf8))
            return
        }
        // Missing core/plugin/data assets must remain visible failures.
        guard fileManager.fileExists(atPath: targetFileURL.path) else {
            GameLogManager.shared.log("未找到文件 (404): \(sanitizedPath)", level: .error)
            sendResponse(connection: connection, statusCode: 404, headers: [:], body: method == "HEAD" ? Data() : Data("Not Found".utf8))
            return
        }

        let resource: ResourceFile
        do {
            resource = try coordinatedOpen(targetFileURL)
        } catch {
            GameLogManager.shared.log("文件读取失败 (500): \(sanitizedPath): \(error.localizedDescription)", level: .error)
            sendResponse(connection: connection, statusCode: 500, headers: [:], body: Data("Read Error".utf8))
            return
        }
        // Same origin is reused between games: revalidate with a session-specific
        // validator instead of serving fresh cached files from the previous game.
        let isSave = relativePath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            .lowercased().hasPrefix("save/")
        let fileExt = targetFileURL.pathExtension.lowercased()
        // 本地回环读盘耗时 <1ms；禁止 WebKit MemoryCache/NetworkCache 二次缓存大体积图片、音频和视频，
        // 避免原始文件字节与解码后的位图/PCM 同时滞留在 WebKit 进程内存中。
        let isHeavyMedia = [
            "png", "jpg", "jpeg", "gif", "webp", "rpgmvp", "png_",
            "ogg", "m4a", "mp3", "wav", "rpgmvo", "rpgmvm", "ogg_", "m4a_",
            "mp4", "webm"
        ].contains(fileExt)
        let bypassHTTPCache = isSave || isHeavyMedia
        let etag = "W/\"\(session.uuidString)-\(resource.size)-\(resource.modified)\""
        let cacheHeaders = bypassHTTPCache ? ["Cache-Control": "no-store"] :
            ["Cache-Control": "private, no-cache", "ETag": etag]
        if !bypassHTTPCache, requestHeaders["if-none-match"] == etag {
            sendResponse(connection: connection, statusCode: 304, headers: cacheHeaders, body: Data())
            return
        }
        let scriptName = targetFileURL.lastPathComponent.lowercased()
        let installsRuntime = [
            "rpg_managers.js", "rmmz_managers.js", "drill_coreofglobalsave.js",
            "drill_eventmutiswitch.js", "yep_x_coreupdatesopt.js", "ocram_audio_ex.js"
        ].contains(scriptName)
        let needsAdapter = installsRuntime || [
            "rpg_core.js", "drill_coreofactionsequence.js", "drill_dialogcharouterglow.js",
            "mpp_choiceex.js", "drill_titletiledgif.js"
        ].contains(scriptName)
        var fileData = Data()
        if needsAdapter {
            do { fileData = try coordinatedRead(targetFileURL) }
            catch {
                sendResponse(connection: connection, statusCode: 500, headers: [:], body: Data("Read Error".utf8))
                return
            }
        }

        if ["rpg_core.js", "yep_x_coreupdatesopt.js"].contains(scriptName),
           let source = String(data: fileData, encoding: .utf8) {
            // Only adapt the known synchronous MV snap and blur sequences. Keep borrowed
            // CanvasRenderer targets intact. YEP defines Bitmap.snap again after the core.
            let snapshot = #"if \(Graphics\.isWebGL\(\)\) \{\s*canvas = Graphics\._renderer\.extract\.canvas\(renderTexture\);\s*\} else \{\s*canvas = renderTexture\.baseTexture\._canvasRenderTarget\.canvas;\s*\}\s*context\.drawImage\(canvas, 0, 0\);"#
            let draw = """
            if (Graphics.isWebGL() && window.__emuDrawWebGLSnapshot) {
                window.__emuDrawWebGLSnapshot(context, Graphics._renderer.extract, renderTexture);
            } else {
                canvas = Graphics.isWebGL() ? Graphics._renderer.extract.canvas(renderTexture) : renderTexture.baseTexture._canvasRenderTarget.canvas;
                context.drawImage(canvas, 0, 0);
            }
            """
            let blurPassEnd = #"(Bitmap\.prototype\.blur = function\(\) \{\s*for \(var i = 0; i < 2; i\+\+\) \{[^{}]*var tempCanvas = document\.createElement\('canvas'\);[^{}]*for \(var y = 0; y < 3; y\+\+\) \{\s*for \(var x = 0; x < 3; x\+\+\) \{\s*context\.drawImage\(tempCanvas, x, y, w, h, 0, 0, w, h\);\s*\}\s*\}\s*context\.restore\(\);)"#
            let adapted = source.replacingOccurrences(of: snapshot, with: draw, options: .regularExpression)
                .replacingOccurrences(of: blurPassEnd, with: "$1\n        tempCanvas.width = tempCanvas.height = 1;", options: .regularExpression)
            fileData = Data(adapted.utf8)
        }
        // Install synchronously after the managers and core audio/update plugins are defined.
        if scriptName == "yep_x_coreupdatesopt.js", let source = String(data: fileData, encoding: .utf8) {
            // Keep YEP's explicit canvas/webgl switches and custom renderer policies.
            let condition = "else if (this.shouldUseCanvasRenderer()) {"
            let adapted = "else if (window.__emuPreferMVCanvas ? window.__emuPreferMVCanvas(this) : this.shouldUseCanvasRenderer()) {"
            fileData = Data(source.replacingOccurrences(of: condition, with: adapted).utf8)
        }
        if installsRuntime {
            fileData.append(Data("\n;window.__emuInstallRuntime && window.__emuInstallRuntime();\n".utf8))
        }

        if scriptName == "drill_dialogcharouterglow.js",
           var source = String(data: fileData, encoding: .utf8) {
            // This plugin version stores a one-based default as a zero-based index.
            // Match the known implementation exactly; leave other versions alone.
            let brokenDefault = "DrillUp.g_DCOG_shadowColorIndex = Number(DrillUp.parameters[\"默认外发光颜色ID(全局)\"] || 1);"
            if source.contains(brokenDefault) {
                source = source.replacingOccurrences(of: brokenDefault, with:
                    "DrillUp.g_DCOG_shadowColorIndex = Number(DrillUp.parameters[\"默认外发光颜色ID(全局)\"] || 1) - 1;")
                source = source.replacingOccurrences(of: "if( color_index == 0 ){ color_index = 11; }", with:
                    "if( !DrillUp.g_DCOG_color_list[color_index] || !DrillUp.g_DCOG_color_list[color_index].color ){ color_index = DrillUp.g_DCOG_shadowColorIndex; }")
                fileData = Data(source.utf8)
            }
        }

        if scriptName == "mpp_choiceex.js",
           let source = String(data: fileData, encoding: .utf8) {
            // MPP appends a synthetic cancel result after the visible commands.
            // That result has no Window_Command row and cannot be queried for enabled.
            let broken = "this.isCancelEnabled() && index !== type && !this.isCommandEnabled(index)"
            let fixed = "this.isCancelEnabled() && index >= 0 && index < this.maxItems() && index !== type && !this.isCommandEnabled(index)"
            fileData = Data(source.replacingOccurrences(of: broken, with: fixed).utf8)
        }

        if scriptName == "drill_titletiledgif.js",
           var source = String(data: fileData, encoding: .utf8) {
            let preload = "this._drill_TTG_preloadTank.push( ImageManager.loadBitmap( temp_data['src_img_file'], src_img_list[j], temp_data['tint'], temp_data['smooth'] ) );"
            let create = "temp_sprite_data['src_bitmaps'].push( ImageManager.loadBitmap( temp_sprite_data['src_img_file'], temp_sprite_data['src_img'][j], temp_sprite_data['tint'], temp_sprite_data['smooth'] ) );"
            let initial = "temp_sprite.bitmap = temp_sprite_data['src_bitmaps'][0];"
            let advance = "temp_sprite.bitmap = temp_data['src_bitmaps'][inter];"
            let timing = "temp_sprite['_time'] += 1;"
            // Apply as one adapter only to the verified plugin implementation.
            if [preload, create, initial, advance, timing].allSatisfy({ source.contains($0) }) {
                source = source.replacingOccurrences(of: preload, with: "/* Frames are loaded on demand by Emu. */")
                source = source.replacingOccurrences(of: create, with: "temp_sprite_data['src_bitmaps'].push(null);")
                source = source.replacingOccurrences(of: initial, with: "temp_sprite.bitmap = window.__emuTitleFrame(temp_sprite_data, 0);")
                source = source.replacingOccurrences(of: timing, with: "if (!temp_sprite.visible) continue; temp_sprite['_time'] += 1;")
                source = source.replacingOccurrences(of: advance, with: "var nextFrame = window.__emuTitleFrame(temp_data, inter); if (!nextFrame.isReady()) { temp_sprite['_time'] -= 1; continue; } temp_sprite.bitmap = nextFrame;")
                fileData = Data(source.utf8)
            }
        }

        if scriptName == "drill_coreofactionsequence.js",
           var source = String(data: fileData, encoding: .utf8) {
            // The uploaded project marks 41 action/state groups for preload
            // (about 3332 frames) and packs up to 1952 frames into a single
            // sequence that Drill_COAS_SpriteDecorator otherwise loads and pins
            // all at once. On iOS that exceeds WebKit's memory limit.
            // Keep normal on-demand frame loading without changing original files.
            let statePreload = "if( state_data['gif_preload'] == true ){"
            let actionPreload = "if( act_data['gif_preload'] == true ){"
            let stateReplacement = "if( false && state_data['gif_preload'] == true ){"
            let actionReplacement = "if( false && act_data['gif_preload'] == true ){"
            let decoratorStateLoad = "for(var i = 0; i < data['state_tank'].length ; i++){"
            let decoratorActionLoad = "for(var i = 0; i < data['act_tank'].length ; i++){"
            let decoratorStateReplacement = "for(var i = 0; false && i < data['state_tank'].length ; i++){"
            let decoratorActionReplacement = "for(var i = 0; false && i < data['act_tank'].length ; i++){"
            let waitPreload = "if( this._drill_controller._drill_waitForPreload == false ){ return; }"
            let waitPreloadReplacement = "if( this._drill_controller._drill_waitForPreload == false ){ return; } if( this._drill_controller._drill_visible == true && this._drill_controller._drill_curBitmapName != \"\" ){ var cur_bitmap = window.__emuActionFrame ? window.__emuActionFrame( this._drill_controller ) : ImageManager.loadBitmap( this._drill_controller._drill_curBitmapPath, this._drill_controller._drill_curBitmapName, this._drill_controller._drill_curBitmapTint, this._drill_controller._drill_curBitmapSmooth ); if( cur_bitmap && typeof cur_bitmap.isReady === \"function\" && cur_bitmap.isReady() == false ){ return false; } }"
            let updateLoad = "var temp_bitmap = ImageManager.loadBitmap("
            let updateLoadReplacement = "var temp_bitmap = window.__emuActionFrame ? window.__emuActionFrame( this._drill_controller ) : ImageManager.loadBitmap("
            var adapted = false
            let stateCount = source.components(separatedBy: statePreload).count - 1
            let actionCount = source.components(separatedBy: actionPreload).count - 1
            if stateCount == 1 && actionCount == 1 {
                source = source.replacingOccurrences(of: statePreload, with: stateReplacement)
                source = source.replacingOccurrences(of: actionPreload, with: actionReplacement)
                adapted = true
            }
            let decStateCount = source.components(separatedBy: decoratorStateLoad).count - 1
            let decActCount = source.components(separatedBy: decoratorActionLoad).count - 1
            let waitCount = source.components(separatedBy: waitPreload).count - 1
            if decStateCount == 1 && decActCount == 1 && waitCount == 1 {
                source = source.replacingOccurrences(of: decoratorStateLoad, with: decoratorStateReplacement)
                source = source.replacingOccurrences(of: decoratorActionLoad, with: decoratorActionReplacement)
                source = source.replacingOccurrences(of: waitPreload, with: waitPreloadReplacement)
                if source.components(separatedBy: updateLoad).count - 1 == 1 {
                    source = source.replacingOccurrences(of: updateLoad, with: updateLoadReplacement)
                }
                adapted = true
            }
            if adapted {
                fileData = Data(source.utf8)
                GameLogManager.shared.log("已关闭动作序列的整组预加载，改为按需加载（保留原插件文件）", level: .info)
            }
        }

        var hasInMemoryBody = needsAdapter
        if !hasInMemoryBody, method == "GET", requestHeaders["range"] == nil,
           let downscaled = downscaleLargeImageIfNeeded(url: targetFileURL, relativePath: sanitizedPath,
                                                        size: resource.size, modified: resource.modified) {
            fileData = downscaled
            hasInMemoryBody = true
        }

        let totalCount = hasInMemoryBody ? fileData.count : resource.size
        let mime = mimeType(for: targetFileURL.pathExtension)
        
        // 4. 解析 HTTP Range 请求 (iOS WebKit 流媒体核心要求)
        if let rangeHeader = requestHeaders["range"], rangeHeader.hasPrefix("bytes="),
           requestHeaders["if-range"] == nil {
            let rangeSpec = String(rangeHeader.dropFirst(6))
            let parts = rangeSpec.split(separator: "-", omittingEmptySubsequences: false)
            var start = -1
            var end = -1
            if parts.count == 2, !rangeSpec.contains(","), totalCount > 0 {
                if parts[0].isEmpty, let suffix = Int(parts[1]), suffix > 0 {
                    start = max(0, totalCount - suffix)
                    end = totalCount - 1
                } else if let first = Int(parts[0]), first >= 0 {
                    start = first
                    if parts[1].isEmpty { end = totalCount - 1 }
                    else if let last = Int(parts[1]), last >= 0 { end = min(last, totalCount - 1) }
                }
            }
            guard start >= 0, start <= end, start < totalCount else {
                sendResponse(connection: connection, statusCode: 416,
                             headers: ["Content-Range": "bytes */\(totalCount)"], body: Data())
                return
            }

            let chunkLength = end - start + 1
            
            var headers: [String: String] = [
                "Content-Type": mime,
                "Content-Range": "bytes \(start)-\(end)/\(totalCount)",
                "Content-Length": "\(chunkLength)",
                "Accept-Ranges": "bytes",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
                "Cache-Control": "no-cache"
            ]
            
            let chunkKb = max(1, chunkLength / 1024)
            GameLogManager.shared.log("🎵 音频流: \(sanitizedPath) (\(chunkKb) KB)", level: .server)
            headers.merge(cacheHeaders) { _, new in new }
            if method == "HEAD" {
                sendResponse(connection: connection, statusCode: 206, headers: headers, body: Data())
            } else if hasInMemoryBody {
                sendResponse(connection: connection, statusCode: 206, headers: headers,
                             body: fileData.subdata(in: start..<(start + chunkLength)))
            } else {
                sendFile(connection: connection, statusCode: 206, headers: headers,
                         resource: resource, offset: start, length: chunkLength)
            }
            return
        }
        
        // 5. 普通全量请求 200 OK
        let kb = max(1, totalCount / 1024)
        let ext = targetFileURL.pathExtension.lowercased()
        let icon: String
        if ["js"].contains(ext) {
            icon = "📜 脚本"
        } else if ["json"].contains(ext) {
            icon = "📋 数据"
        } else if ["png", "jpg", "jpeg", "gif", "webp"].contains(ext) {
            icon = "🎨 贴图"
        } else if ["ogg", "m4a", "mp3", "wav"].contains(ext) {
            icon = "🎵 音频"
        } else if sanitizedPath == "index.html" {
            icon = "🌐 入口"
        } else {
            icon = "📦 资源"
        }
        GameLogManager.shared.log("\(icon): \(sanitizedPath) (\(kb) KB)", level: .success)
        
        var headers: [String: String] = [
            "Content-Type": mime,
            "Content-Length": "\(totalCount)",
            "Accept-Ranges": "bytes",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
            "Cache-Control": "no-cache"
        ]
        
        headers.merge(cacheHeaders) { _, new in new }
        if method == "HEAD" || hasInMemoryBody {
            sendResponse(connection: connection, statusCode: 200, headers: headers, body: method == "HEAD" ? Data() : fileData)
        } else {
            sendFile(connection: connection, statusCode: 200, headers: headers,
                     resource: resource, offset: 0, length: totalCount)
        }
    }
    
    /// 带缓存的大小写不敏感递归查找文件（解决 Windows 到 iOS APFS 的路径大小写不一致并加速二次查找）
    private func resolveCaseInsensitiveFile(root: URL, relativePath: String) -> URL? {
        let fm = FileManager.default
        let cacheKey = root.standardizedFileURL.path + "/" + relativePath
        
        // 极速快路径：直接尝试原生路径 (匹配直接存在的情况)
        let directURL = root.appendingPathComponent(relativePath)
        if fm.fileExists(atPath: directURL.path) {
            return directURL
        }
        
        // 内存缓存查找
        cacheLock.lock()
        if let cached = resolvedPathCache[cacheKey], fm.fileExists(atPath: cached.path) {
            cacheLock.unlock()
            return cached
        }
        cacheLock.unlock()
        
        let components = relativePath.components(separatedBy: "/").filter { !$0.isEmpty }
        var currentURL = root
        
        for component in components {
            guard let contents = try? fm.contentsOfDirectory(atPath: currentURL.path) else {
                return nil
            }
            if let matched = contents.first(where: { $0.caseInsensitiveCompare(component) == .orderedSame }) {
                currentURL = currentURL.appendingPathComponent(matched)
            } else {
                return nil
            }
        }
        let result = fm.fileExists(atPath: currentURL.path) ? currentURL : nil
        if let found = result {
            cacheLock.lock()
            resolvedPathCache[cacheKey] = found
            cacheLock.unlock()
        }
        return result
    }
    
    // One 64 KiB read per processed send: a slow client cannot queue a full
    // asset in memory. The descriptor is released on completion/cancellation.
    private func sendFile(connection: NWConnection, statusCode: Int, headers: [String: String],
                          resource: ResourceFile, offset: Int, length: Int) {
        queue.async {
            guard self.connections[ObjectIdentifier(connection)] === connection else { connection.cancel(); return }
            self.beginSendingFile(connection: connection, statusCode: statusCode, headers: headers,
                                  resource: resource, offset: offset, length: length)
        }
    }

    private func beginSendingFile(connection: NWConnection, statusCode: Int, headers: [String: String],
                                  resource: ResourceFile, offset: Int, length: Int) {
        do { try resource.handle.seek(toOffset: UInt64(offset)) }
        catch {
            sendResponse(connection: connection, statusCode: 500, headers: [:], body: Data("Read Error".utf8))
            return
        }
        connection.send(content: responseHeaders(statusCode: statusCode, headers: headers, length: length),
                        isComplete: true, completion: .contentProcessed { error in
            guard error == nil else { connection.cancel(); return }
            self.sendFileChunk(connection: connection, resource: resource, remaining: length)
        })
    }

    private func sendFileChunk(connection: NWConnection, resource: ResourceFile, remaining: Int) {
        guard connections[ObjectIdentifier(connection)] === connection else { connection.cancel(); return }
        do {
            let chunk = try resource.handle.read(upToCount: min(64 * 1024, remaining)) ?? Data()
            guard !chunk.isEmpty || remaining == 0 else { connection.cancel(); return }
            let rest = remaining - chunk.count
            connection.send(content: chunk, contentContext: rest == 0 ? .finalMessage : .defaultMessage,
                            isComplete: true, completion: .contentProcessed { error in
                if error != nil || rest == 0 { connection.cancel(); return }
                self.sendFileChunk(connection: connection, resource: resource, remaining: rest)
            })
        } catch { connection.cancel() }
    }

    private func sendResponse(connection: NWConnection, statusCode: Int, headers: [String: String], body: Data) {
        let header = responseHeaders(statusCode: statusCode, headers: headers, length: body.count)
        // Send headers separately, avoiding a second full copy of the body.
        queue.async {
            guard self.connections[ObjectIdentifier(connection)] === connection else { connection.cancel(); return }
            connection.send(content: header, isComplete: true, completion: .contentProcessed { error in
                guard error == nil else { connection.cancel(); return }
                connection.send(content: body, contentContext: .finalMessage, isComplete: true,
                                completion: .contentProcessed { _ in connection.cancel() })
            })
        }
    }

    private func responseHeaders(statusCode: Int, headers: [String: String], length: Int) -> Data {
        let statusText: String
        switch statusCode {
        case 200: statusText = "OK"
        case 206: statusText = "Partial Content"
        case 304: statusText = "Not Modified"
        case 400: statusText = "Bad Request"
        case 409: statusText = "Conflict"
        case 416: statusText = "Range Not Satisfiable"
        case 500: statusText = "Internal Server Error"
        case 403: statusText = "Forbidden"
        case 404: statusText = "Not Found"
        case 405: statusText = "Method Not Allowed"
        default: statusText = "Error"
        }
        
        var effectiveHeaders = headers
        effectiveHeaders["Connection"] = "close"
        if statusCode == 304 { effectiveHeaders.removeValue(forKey: "Content-Length") }
        else if effectiveHeaders["Content-Length"] == nil { effectiveHeaders["Content-Length"] = "\(length)" }
        effectiveHeaders["Access-Control-Allow-Origin"] = "*"
        if effectiveHeaders["Cache-Control"] == nil { effectiveHeaders["Cache-Control"] = "no-store" }
        
        var headerString = "HTTP/1.1 \(statusCode) \(statusText)\r\n"
        for (key, val) in effectiveHeaders {
            headerString += "\(key): \(val)\r\n"
        }
        headerString += "\r\n"
        
        return Data(headerString.utf8)
    }

    // MARK: - 原生资源解析、RPG Maker 加密还原与硬件大图降采样

    private func loadEncryptionKey(root: URL) -> [UInt8]? {
        guard let systemURL = resolveCaseInsensitiveFile(root: root, relativePath: "data/System.json"),
              contained(systemURL, in: root),
              let data = try? Data(contentsOf: systemURL),
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let hex = json["encryptionKey"] as? String else {
            return nil
        }
        let cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        guard cleaned.count == 32 else { return nil }
        var bytes: [UInt8] = []
        bytes.reserveCapacity(16)
        var idx = cleaned.startIndex
        for _ in 0..<16 {
            let next = cleaned.index(idx, offsetBy: 2)
            guard let b = UInt8(cleaned[idx..<next], radix: 16) else { return nil }
            bytes.append(b)
            idx = next
        }
        return bytes
    }

    /// 供 NativeAudioEngine 使用：解析游戏内音频路径（大小写不敏感、.ogg/.m4a 自动回退、支持加密扩展名 .rpgmvo/.ogg_/.rpgmvm/.m4a_）
    func resolveAudioAsset(relativePath: String) -> (url: URL, isEncrypted: Bool)? {
        cacheLock.lock()
        let root = sharedRootURL
        cacheLock.unlock()
        guard let root else { return nil }

        var cleaned = relativePath
        if let qIdx = cleaned.firstIndex(of: "?") { cleaned = String(cleaned[..<qIdx]) }
        if let range = cleaned.range(of: "://") {
            let afterScheme = cleaned[range.upperBound...]
            if let slashIdx = afterScheme.firstIndex(of: "/") {
                cleaned = String(afterScheme[slashIdx...])
            }
        }
        cleaned = (cleaned.removingPercentEncoding ?? cleaned).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !cleaned.isEmpty else { return nil }

        let base = (cleaned as NSString).deletingPathExtension
        let ext = (cleaned as NSString).pathExtension.lowercased()
        let candidates: [(String, Bool)] = [
            (cleaned, ["rpgmvo", "rpgmvm", "ogg_", "m4a_"].contains(ext)),
            (base + ".ogg", false),
            (base + ".m4a", false),
            (base + ".mp3", false),
            (base + ".wav", false),
            (base + ".rpgmvo", true),
            (base + ".ogg_", true),
            (base + ".rpgmvm", true),
            (base + ".m4a_", true)
        ]
        var seen = Set<String>()
        for (candidate, encrypted) in candidates where seen.insert(candidate.lowercased()).inserted {
            if let matched = resolveCaseInsensitiveFile(root: root, relativePath: candidate),
               contained(matched, in: root) {
                return (matched, encrypted)
            }
        }
        return nil
    }

    /// 原生还原 RPG Maker MV/MZ 加密资源（跳过 16 字节头并对前 16 字节与 encryptionKey 异或）
    func decryptRPGMakerData(_ data: Data) -> Data? {
        cacheLock.lock()
        let key = encryptionKeyBytes
        cacheLock.unlock()
        guard let key, key.count == 16, data.count > 32 else { return nil }
        var body = Data(data.dropFirst(16))
        body.withUnsafeMutableBytes { raw in
            guard let ptr = raw.bindMemory(to: UInt8.self).baseAddress else { return }
            for i in 0..<16 {
                ptr[i] ^= key[i]
            }
        }
        return body
    }

    /// 原生重新封装 RPG Maker MV/MZ 加密资源（保留原始 16 字节头并将前 16 字节异或加密）
    private func encryptRPGMakerData(_ plain: Data, header: Data) -> Data? {
        cacheLock.lock()
        let key = encryptionKeyBytes
        cacheLock.unlock()
        guard let key, key.count == 16, header.count == 16, plain.count >= 16 else { return nil }
        var body = plain
        body.withUnsafeMutableBytes { raw in
            guard let ptr = raw.bindMemory(to: UInt8.self).baseAddress else { return }
            for i in 0..<16 {
                ptr[i] ^= key[i]
            }
        }
        var out = Data(capacity: 16 + body.count)
        out.append(header)
        out.append(body)
        return out
    }

    /// 硬件安全大图降采样：仅对白名单独立全图目录（pictures/parallaxes/battlebacks/titles）中
    /// 超过 2048px 的巨型贴图（含明文 png/jpg/webp 与加密 rpgmvp/png_）做 ImageIO 硬件等比缩图（封顶 1536px），
    /// 绝不触碰按格子切块的 tilesets/characters/faces/system。
    private func downscaleLargeImageIfNeeded(url: URL, relativePath: String, size: Int, modified: TimeInterval) -> Data? {
        let lowerPath = relativePath.lowercased()
        let ext = url.pathExtension.lowercased()
        let isEncryptedImg = ["rpgmvp", "png_"].contains(ext)
        guard isEncryptedImg || ["png", "jpg", "jpeg", "webp"].contains(ext) else { return nil }
        let safeFolders = ["img/pictures/", "img/parallaxes/", "img/battlebacks1/", "img/battlebacks2/", "img/titles1/", "img/titles2/"]
        guard safeFolders.contains(where: { lowerPath.contains($0) }) else { return nil }

        let targetMaxSide = 1536
        let threshold = 2048
        let cacheDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("EmuDownscaledImages", isDirectory: true)
        let cacheKey = SHA256.hash(data: Data("\(url.path)|\(size)|\(modified)|\(targetMaxSide)".utf8))
            .map { String(format: "%02x", $0) }.joined() + "." + ext
        let cacheFile = cacheDir?.appendingPathComponent(cacheKey)
        if let cacheFile, let cached = try? Data(contentsOf: cacheFile) {
            return cached
        }

        let source: CGImageSource
        var encryptedHeader: Data? = nil
        if isEncryptedImg {
            // 仅对超过 512KB 的加密大图尝试解头检测，小图直接放行零开销
            guard size > 512 * 1024,
                  let raw = try? coordinatedRead(url),
                  raw.count > 32,
                  let decrypted = decryptRPGMakerData(raw),
                  let src = CGImageSourceCreateWithData(decrypted as CFData, nil) else {
                return nil
            }
            encryptedHeader = Data(raw.prefix(16))
            source = src
        } else {
            // 仅读取图片头部分辨率，不解码像素，耗时 <0.2ms
            guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
            source = src
        }

        guard let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = props[kCGImagePropertyPixelWidth] as? Int,
              let height = props[kCGImagePropertyPixelHeight] as? Int else {
            return nil
        }
        guard max(width, height) > threshold else { return nil }

        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: false,
            kCGImageSourceThumbnailMaxPixelSize: targetMaxSide
        ]
        guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return nil
        }
        let outData = NSMutableData()
        let isJpeg = (ext == "jpg" || ext == "jpeg")
        let uti = isJpeg ? UTType.jpeg.identifier : UTType.png.identifier
        guard let dest = CGImageDestinationCreateWithData(outData, uti as CFString, 1, nil) else {
            return nil
        }
        let destProps: [CFString: Any] = isJpeg ? [kCGImageDestinationLossyCompressionQuality: 0.85] : [:]
        CGImageDestinationAddImage(dest, thumbnail, destProps as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }

        let finalData: Data
        if let header = encryptedHeader {
            guard let reencrypted = encryptRPGMakerData(outData as Data, header: header) else { return nil }
            finalData = reencrypted
        } else {
            finalData = outData as Data
        }
        if let cacheDir, let cacheFile {
            try? FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
            try? finalData.write(to: cacheFile, options: .atomic)
        }
        GameLogManager.shared.log("[原生降采样] \(relativePath) (\(width)x\(height) -> \(thumbnail.width)x\(thumbnail.height))", level: .info)
        return finalData
    }

    private func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js": return "application/javascript; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "css": return "text/css"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "svg": return "image/svg+xml"
        case "ogg": return "audio/ogg"
        case "m4a": return "audio/mp4"
        case "mp3": return "audio/mpeg"
        case "wav": return "audio/wav"
        case "mp4": return "video/mp4"
        case "webm": return "video/webm"
        case "woff", "woff2": return "font/woff2"
        case "ttf": return "font/ttf"
        case "rpgsave", "rmmzsave": return "application/octet-stream"
        default: return "application/octet-stream"
        }
    }
}
