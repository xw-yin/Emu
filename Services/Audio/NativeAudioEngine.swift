import Foundation
import AVFoundation

/// 原生流式音频引擎（运行在拥有 Increased Memory Limit 的主 App 进程中）
/// 将 RPG Maker MV/MZ 的长音频（BGM / BGS / ME / Voice）彻底移出 WebKit WebContent 进程：
/// - OGG Vorbis 通过 C 层 stb_vorbis 逐块流式解码（每次仅 4096 帧 ≈ 32KB），彻底消灭 200~350MB WASM 堆与百兆 PCM
/// - M4A / MP3 / WAV 通过 AVAudioFile 硬件流式读取
/// - 完整支持 LOOPSTART / LOOPLENGTH 样本级精准无缝循环、音量/音调/声像/淡入淡出、以及加密音频原生解密
final class NativeAudioEngine {
    static let shared = NativeAudioEngine()
    
    /// 向前端 JS 回传状态事件（ready / ended / error）
    var onEvent: ((_ id: Int, _ event: String, _ payload: [String: Any]) -> Void)?
    
    private let queue = DispatchQueue(label: "com.emu.nativeaudio", qos: .userInitiated)
    private let engine = AVAudioEngine()
    private var channels: [Int: StreamChannel] = [:]
    private var seChannels: [Int: SEChannel] = [:]
    private var sePool: [SEPoolSlot] = []
    private var seCache: [String: AVAudioPCMBuffer] = [:]
    private var seCacheOrder: [String] = []
    private var seSlotSeq: UInt64 = 0
    private let sePoolSize = 12
    private let maxSECacheEntries = 48
    private let seFormat = AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 2)!
    private var isEngineStarted = false
    private var isHostPaused = false
    
    private init() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleEngineConfigChange(_:)),
            name: .AVAudioEngineConfigurationChange,
            object: engine
        )
    }
    
    deinit {
        NotificationCenter.default.removeObserver(self)
    }
    
    // MARK: - 音频源协议（统一 OGG 与 AVAudioFile 流式读取）
    
    private protocol AudioChunkSource: AnyObject {
        var format: AVAudioFormat { get }
        var totalFrames: UInt32 { get }
        var loopStart: UInt32 { get }
        var loopLength: UInt32 { get }
        var currentFrame: UInt32 { get }
        func read(into buffer: AVAudioPCMBuffer, maxFrames: AVAudioFrameCount) -> AVAudioFrameCount
        func seek(to frame: UInt32) -> Bool
        func close()
    }
    
    private final class OggChunkSource: AudioChunkSource {
        private var stream: OpaquePointer?
        let format: AVAudioFormat
        let totalFrames: UInt32
        let loopStart: UInt32
        let loopLength: UInt32
        
        var currentFrame: UInt32 {
            guard let stream else { return 0 }
            return emu_ogg_tell(stream)
        }
        
        init?(fileURL: URL) {
            var info = EmuOggInfo()
            guard let s = emu_ogg_open_file(fileURL.path, &info),
                  info.sampleRate > 0, info.channels > 0,
                  let fmt = AVAudioFormat(standardFormatWithSampleRate: Double(info.sampleRate),
                                          channels: AVAudioChannelCount(info.channels)) else {
                return nil
            }
            self.stream = s
            self.format = fmt
            self.totalFrames = info.totalSamples
            self.loopStart = info.loopStart
            self.loopLength = info.loopLength
        }
        
        init?(memoryData: Data) {
            var info = EmuOggInfo()
            let opened: OpaquePointer? = memoryData.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return nil }
                return emu_ogg_open_memory(base, Int32(memoryData.count), &info)
            }
            guard let s = opened,
                  info.sampleRate > 0, info.channels > 0,
                  let fmt = AVAudioFormat(standardFormatWithSampleRate: Double(info.sampleRate),
                                          channels: AVAudioChannelCount(info.channels)) else {
                return nil
            }
            self.stream = s
            self.format = fmt
            self.totalFrames = info.totalSamples
            self.loopStart = info.loopStart
            self.loopLength = info.loopLength
        }
        
        func read(into buffer: AVAudioPCMBuffer, maxFrames: AVAudioFrameCount) -> AVAudioFrameCount {
            guard let stream, let channelData = buffer.floatChannelData else { return 0 }
            let channelsPtr = UnsafeRawPointer(channelData).assumingMemoryBound(to: UnsafeMutablePointer<Float>?.self)
            let count = emu_ogg_read_planar_float(stream, channelsPtr, Int32(format.channelCount), Int32(maxFrames))
            buffer.frameLength = AVAudioFrameCount(max(0, count))
            return buffer.frameLength
        }
        
        func seek(to frame: UInt32) -> Bool {
            guard let stream else { return false }
            return emu_ogg_seek(stream, frame) != 0
        }
        
        func close() {
            if let s = stream {
                emu_ogg_close(s)
                stream = nil
            }
        }
        
        deinit { close() }
    }
    
    private final class AVFileChunkSource: AudioChunkSource {
        private var file: AVAudioFile?
        private var tempFileURL: URL?
        let format: AVAudioFormat
        let totalFrames: UInt32
        let loopStart: UInt32 = 0
        let loopLength: UInt32 = 0
        
        var currentFrame: UInt32 {
            guard let file else { return 0 }
            return UInt32(max(0, file.framePosition))
        }
        
        init?(fileURL: URL, isTemporary: Bool = false) {
            guard let f = try? AVAudioFile(forReading: fileURL, commonFormat: .pcmFormatFloat32, interleaved: false) else {
                if isTemporary { try? FileManager.default.removeItem(at: fileURL) }
                return nil
            }
            self.file = f
            self.tempFileURL = isTemporary ? fileURL : nil
            self.format = f.processingFormat
            self.totalFrames = UInt32(max(0, f.length))
        }
        
        func read(into buffer: AVAudioPCMBuffer, maxFrames: AVAudioFrameCount) -> AVAudioFrameCount {
            guard let file else { return 0 }
            buffer.frameLength = 0
            do {
                try file.read(into: buffer, frameCount: maxFrames)
                return buffer.frameLength
            } catch {
                return 0
            }
        }
        
        func seek(to frame: UInt32) -> Bool {
            guard let file else { return false }
            let clamped = min(AVAudioFramePosition(frame), file.length)
            file.framePosition = max(0, clamped)
            return true
        }
        
        func close() {
            file = nil
            if let tmp = tempFileURL {
                try? FileManager.default.removeItem(at: tmp)
                tempFileURL = nil
            }
        }
        
        deinit { close() }
    }
    
    // MARK: - 单通道流式播放器
    
    private final class StreamChannel {
        let id: Int
        let source: AudioChunkSource
        let playerNode = AVAudioPlayerNode()
        let varispeedNode = AVAudioUnitVarispeed()
        
        var loop = false
        var volume: Float = 1.0
        var pitch: Float = 1.0
        var pan: Float = 0.0
        var isPlaying = false
        var isPausedByHost = false
        var generation: UInt64 = 0
        var scheduledBuffers = 0
        var reachedEOF = false
        var fadeTimer: DispatchSourceTimer?
        var pendingFadeIn: Double?
        var pendingFadeTo: (target: Float, duration: Double)?
        let displayName: String
        
        private let chunkFrames: AVAudioFrameCount = 4096
        private let maxBufferedChunks = 3
        
        init(id: Int, displayName: String, source: AudioChunkSource) {
            self.id = id
            self.displayName = displayName
            self.source = source
        }
        
        var durationSeconds: Double {
            guard source.format.sampleRate > 0 else { return 0 }
            return Double(source.totalFrames) / source.format.sampleRate
        }
        
        var currentPositionSeconds: Double {
            guard source.format.sampleRate > 0 else { return 0 }
            if isPlaying, let nodeTime = playerNode.lastRenderTime,
               let playerTime = playerNode.playerTime(forNodeTime: nodeTime),
               playerTime.sampleRate > 0 {
                // 使用解码游标减去尚未播放的缓冲估算，避免循环回绕时产生负数
                let bufferedFrames = UInt32(max(0, scheduledBuffers)) * chunkFrames
                let cursor = source.currentFrame
                let approx = cursor > bufferedFrames ? cursor - bufferedFrames : cursor
                return Double(approx) / source.format.sampleRate
            }
            return Double(source.currentFrame) / source.format.sampleRate
        }
        
        func cancelFade() {
            fadeTimer?.cancel()
            fadeTimer = nil
        }
        
        func scheduleNextChunks(queue: DispatchQueue, onEnded: @escaping (Int) -> Void) {
            let gen = generation
            while isPlaying && !reachedEOF && scheduledBuffers < maxBufferedChunks {
                guard let buffer = AVAudioPCMBuffer(pcmFormat: source.format, frameCapacity: chunkFrames) else {
                    break
                }
                var framesToRead = chunkFrames
                let hasLoopRange = loop && source.loopLength > 0
                let loopEnd = hasLoopRange ? source.loopStart &+ source.loopLength : source.totalFrames
                if hasLoopRange && source.currentFrame < loopEnd {
                    let remainingToLoopEnd = loopEnd - source.currentFrame
                    framesToRead = min(chunkFrames, AVAudioFrameCount(remainingToLoopEnd))
                }
                
                var readCount = source.read(into: buffer, maxFrames: framesToRead)
                if readCount == 0 {
                    if loop {
                        let target = hasLoopRange ? source.loopStart : 0
                        if source.seek(to: target) {
                            readCount = source.read(into: buffer, maxFrames: chunkFrames)
                        }
                    }
                    if readCount == 0 {
                        reachedEOF = true
                        if scheduledBuffers == 0 {
                            isPlaying = false
                            onEnded(id)
                        }
                        break
                    }
                } else if hasLoopRange && source.currentFrame >= loopEnd {
                    _ = source.seek(to: source.loopStart)
                }
                
                scheduledBuffers += 1
                playerNode.scheduleBuffer(buffer) { [weak self] in
                    queue.async {
                        guard let self, self.generation == gen else { return }
                        self.scheduledBuffers = max(0, self.scheduledBuffers - 1)
                        if self.reachedEOF && self.scheduledBuffers == 0 {
                            self.isPlaying = false
                            onEnded(self.id)
                        } else if self.isPlaying {
                            self.scheduleNextChunks(queue: queue, onEnded: onEnded)
                        }
                    }
                }
            }
        }
    }
    
    // MARK: - 预挂载 SE 音效池与轻量句柄（零动态节点挂载 + LRU PCM 缓存，彻底消灭 WebKit SE 解码崩溃）

    private final class SEPoolSlot {
        let playerNode = AVAudioPlayerNode()
        let varispeedNode = AVAudioUnitVarispeed()
        var ownerChannelId: Int?
        var generation: UInt64 = 0
        var isBusy = false
        var startedAt: UInt64 = 0
    }

    private final class SEChannel {
        let id: Int
        let displayName: String
        let pcmBuffer: AVAudioPCMBuffer
        var volume: Float = 1.0
        var pitch: Float = 1.0
        var pan: Float = 0.0
        var isPlaying = false
        var activeSlotIndex: Int?
        var activeSlotGen: UInt64 = 0

        init(id: Int, displayName: String, pcmBuffer: AVAudioPCMBuffer) {
            self.id = id
            self.displayName = displayName
            self.pcmBuffer = pcmBuffer
        }

        var durationSeconds: Double {
            guard pcmBuffer.format.sampleRate > 0 else { return 0 }
            return Double(pcmBuffer.frameLength) / pcmBuffer.format.sampleRate
        }
    }

    // MARK: - JS Bridge 指令入口
    
    func handleMessage(_ body: [String: Any]) {
        guard let action = body["action"] as? String else { return }
        let id = body["id"] as? Int ?? 0
        queue.async { [weak self] in
            guard let self else { return }
            switch action {
            case "load":
                let urlPath = body["url"] as? String ?? ""
                let isSE = body["isSE"] as? Bool ?? false
                self.loadChannel(id: id, relativeURL: urlPath, isSE: isSE)
            case "play":
                let loop = body["loop"] as? Bool ?? false
                let offset = body["offset"] as? Double ?? 0
                let volume = (body["volume"] as? NSNumber)?.floatValue
                let pitch = (body["pitch"] as? NSNumber)?.floatValue
                let pan = (body["pan"] as? NSNumber)?.floatValue
                self.playChannel(id: id, loop: loop, offset: offset, volume: volume, pitch: pitch, pan: pan)
            case "stop":
                self.stopChannel(id: id)
            case "destroy":
                self.destroyChannel(id: id)
            case "volume":
                if let v = (body["value"] as? NSNumber)?.floatValue {
                    self.setVolume(id: id, volume: v)
                }
            case "pitch":
                if let p = (body["value"] as? NSNumber)?.floatValue {
                    self.setPitch(id: id, pitch: p)
                }
            case "pan":
                if let p = (body["value"] as? NSNumber)?.floatValue {
                    self.setPan(id: id, pan: p)
                }
            case "fadeIn":
                let duration = (body["duration"] as? NSNumber)?.doubleValue ?? 0
                self.fadeChannel(id: id, toVolume: nil, fromZero: true, duration: duration, stopOnFinish: false)
            case "fadeOut":
                let duration = (body["duration"] as? NSNumber)?.doubleValue ?? 0
                self.fadeChannel(id: id, toVolume: 0, fromZero: false, duration: duration, stopOnFinish: true)
            case "fadeTo":
                let target = (body["target"] as? NSNumber)?.floatValue ?? 1.0
                let duration = (body["duration"] as? NSNumber)?.doubleValue ?? 0
                self.fadeChannel(id: id, toVolume: max(0, min(1, target)), fromZero: false, duration: duration, stopOnFinish: false)
            case "masterVolume":
                if let v = (body["value"] as? NSNumber)?.floatValue {
                    self.setMasterVolume(v)
                }
            case "pauseAll":
                self.setHostPaused(true)
            case "resumeAll":
                self.setHostPaused(false)
            case "stopAll":
                self.stopAllChannels()
            default:
                break
            }
        }
    }
    
    func stopAll() {
        queue.async { [weak self] in
            self?.stopAllChannels()
        }
    }
    
    func setPaused(_ paused: Bool) {
        queue.async { [weak self] in
            self?.setHostPaused(paused)
        }
    }
    
    // MARK: - 内部实现（全部在 queue 上执行）
    
    private var isSessionConfigured = false
    private var masterVolume: Float = 1.0

    private func configureAudioSessionIfNeeded() throws {
        guard !isSessionConfigured else { return }
        let session = AVAudioSession.sharedInstance()
        // 使用 .playback + .mixWithOthers：避免侧边静音键直接掐掉游戏 BGM，同时与 WebKit SE 完美混音
        try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        try session.setActive(true)
        isSessionConfigured = true
    }

    private func ensureEngineRunning() throws {
        try configureAudioSessionIfNeeded()
        engine.mainMixerNode.outputVolume = masterVolume
        if !engine.isRunning {
            engine.prepare()
            try engine.start()
        }
        isEngineStarted = true
    }
    
    private func openAudioSource(relativeURL: String) -> AudioChunkSource? {
        guard let resolved = LocalGameServer.shared.resolveAudioAsset(relativePath: relativeURL) else {
            return nil
        }
        var coordinationError: NSError?
        var openedSource: AudioChunkSource?
        NSFileCoordinator().coordinate(readingItemAt: resolved.url, options: [], error: &coordinationError) { readableURL in
            let ext = readableURL.pathExtension.lowercased()
            if resolved.isEncrypted {
                guard let rawData = try? Data(contentsOf: readableURL),
                      let decrypted = LocalGameServer.shared.decryptRPGMakerData(rawData) else {
                    return
                }
                if self.isOggData(decrypted) {
                    openedSource = OggChunkSource(memoryData: decrypted)
                    return
                }
                let tmpExt = (ext == "rpgmvm" || ext == "m4a_") ? "m4a" : "mp3"
                let tmpURL = FileManager.default.temporaryDirectory.appendingPathComponent("emu_audio_\(UUID().uuidString).\(tmpExt)")
                if (try? decrypted.write(to: tmpURL, options: .atomic)) != nil {
                    openedSource = AVFileChunkSource(fileURL: tmpURL, isTemporary: true)
                }
                return
            }
            if ext == "ogg" {
                openedSource = OggChunkSource(fileURL: readableURL)
            } else {
                openedSource = AVFileChunkSource(fileURL: readableURL)
            }
        }
        return openedSource
    }
    
    private func isOggData(_ data: Data) -> Bool {
        guard data.count >= 4 else { return false }
        return data[0] == 0x4F && data[1] == 0x67 && data[2] == 0x67 && data[3] == 0x53
    }
    
    private func attachPlayer(_ player: AVAudioPlayerNode, through speed: AVAudioUnitVarispeed,
                              format: AVAudioFormat) throws {
        try configureAudioSessionIfNeeded()
        if let reason = EmuConnectAudioChain(engine, player, speed, format) {
            let details = "\(format.sampleRate) Hz，\(format.channelCount) 声道：\(reason)"
            throw NSError(domain: "Emu.AudioGraph", code: 1, userInfo: [NSLocalizedDescriptionKey: details])
        }
    }

    private func ensureSEPoolReady() throws {
        guard sePool.isEmpty else { return }
        do {
            for _ in 0..<sePoolSize {
                let slot = SEPoolSlot()
                try attachPlayer(slot.playerNode, through: slot.varispeedNode, format: seFormat)
                sePool.append(slot)
            }
        } catch {
            for slot in sePool {
                engine.detach(slot.playerNode)
                engine.detach(slot.varispeedNode)
            }
            sePool.removeAll()
            throw error
        }
    }

    private func cachedSEBuffer(for key: String) -> AVAudioPCMBuffer? {
        guard let buf = seCache[key] else { return nil }
        if let idx = seCacheOrder.firstIndex(of: key) {
            seCacheOrder.remove(at: idx)
        }
        seCacheOrder.append(key)
        return buf
    }

    private func storeSEBuffer(_ buffer: AVAudioPCMBuffer, for key: String) {
        if seCache[key] == nil, seCacheOrder.count >= maxSECacheEntries, let oldest = seCacheOrder.first {
            seCacheOrder.removeFirst()
            seCache.removeValue(forKey: oldest)
        }
        seCache[key] = buffer
        if let idx = seCacheOrder.firstIndex(of: key) {
            seCacheOrder.remove(at: idx)
        }
        seCacheOrder.append(key)
    }

    private func decodeShortSEBuffer(from source: AudioChunkSource) -> AVAudioPCMBuffer? {
        let srcFmt = source.format
        guard srcFmt.sampleRate > 0, srcFmt.channelCount > 0 else { return nil }
        let maxShortFrames = UInt32(srcFmt.sampleRate * 6.0)
        guard source.totalFrames > 0, source.totalFrames <= maxShortFrames else { return nil }
        let total = AVAudioFrameCount(source.totalFrames)
        guard let raw = AVAudioPCMBuffer(pcmFormat: srcFmt, frameCapacity: total) else { return nil }
        var written: AVAudioFrameCount = 0
        let step: AVAudioFrameCount = 4096
        guard let tmp = AVAudioPCMBuffer(pcmFormat: srcFmt, frameCapacity: step) else { return nil }
        while written < total {
            let toRead = min(step, total - written)
            let got = source.read(into: tmp, maxFrames: toRead)
            if got == 0 { break }
            if let dstCh = raw.floatChannelData, let srcCh = tmp.floatChannelData {
                let chCount = Int(srcFmt.channelCount)
                for c in 0..<chCount {
                    memcpy(dstCh[c].advanced(by: Int(written)), srcCh[c], Int(got) * MemoryLayout<Float>.size)
                }
            }
            written += got
        }
        raw.frameLength = written
        guard written > 0 else { return nil }
        if srcFmt.sampleRate == seFormat.sampleRate && srcFmt.channelCount == seFormat.channelCount {
            return raw
        }
        guard let converter = AVAudioConverter(from: srcFmt, to: seFormat) else { return nil }
        let ratio = seFormat.sampleRate / srcFmt.sampleRate
        let outCap = AVAudioFrameCount(ceil(Double(written) * ratio)) + 64
        guard let converted = AVAudioPCMBuffer(pcmFormat: seFormat, frameCapacity: outCap) else { return nil }
        var consumed = false
        var convError: NSError?
        let status = converter.convert(to: converted, error: &convError) { _, outStatus in
            if consumed {
                outStatus.pointee = .endOfStream
                return nil
            }
            consumed = true
            outStatus.pointee = .haveData
            return raw
        }
        guard status != .error, convError == nil, converted.frameLength > 0 else { return nil }
        return converted
    }

    private func loadChannel(id: Int, relativeURL: String, isSE: Bool = false) {
        destroyChannel(id: id)
        if isSE, let resolved = LocalGameServer.shared.resolveAudioAsset(relativePath: relativeURL) {
            let cacheKey = resolved.url.path
            if let cached = cachedSEBuffer(for: cacheKey) {
                let ch = SEChannel(id: id, displayName: relativeURL, pcmBuffer: cached)
                seChannels[id] = ch
                emit(id: id, event: "ready", payload: [
                    "duration": ch.durationSeconds,
                    "sampleRate": seFormat.sampleRate,
                    "loopStart": 0.0,
                    "loopLength": 0.0
                ])
                return
            }
            if let source = openAudioSource(relativeURL: relativeURL) {
                if let pcm = decodeShortSEBuffer(from: source) {
                    source.close()
                    storeSEBuffer(pcm, for: cacheKey)
                    let ch = SEChannel(id: id, displayName: relativeURL, pcmBuffer: pcm)
                    seChannels[id] = ch
                    emit(id: id, event: "ready", payload: [
                        "duration": ch.durationSeconds,
                        "sampleRate": seFormat.sampleRate,
                        "loopStart": 0.0,
                        "loopLength": 0.0
                    ])
                    return
                }
                // 超过 6 秒的长音频自动回落到流式通道
                attachStreamChannel(id: id, relativeURL: relativeURL, source: source)
                return
            }
            emit(id: id, event: "error", payload: ["message": "原生音频无法打开: \(relativeURL)"])
            return
        }
        guard let source = openAudioSource(relativeURL: relativeURL) else {
            emit(id: id, event: "error", payload: ["message": "原生音频无法打开: \(relativeURL)"])
            return
        }
        attachStreamChannel(id: id, relativeURL: relativeURL, source: source)
    }

    private func attachStreamChannel(id: Int, relativeURL: String, source: AudioChunkSource) {
        let channel = StreamChannel(id: id, displayName: relativeURL, source: source)
        do {
            try attachPlayer(channel.playerNode, through: channel.varispeedNode, format: source.format)
        } catch {
            source.close()
            emit(id: id, event: "error", payload: ["message": "音频连接失败 \(relativeURL)：\(error.localizedDescription)"])
            return
        }
        channels[id] = channel
        emit(id: id, event: "ready", payload: [
            "duration": channel.durationSeconds,
            "sampleRate": source.format.sampleRate,
            "loopStart": Double(source.loopStart) / max(1, source.format.sampleRate),
            "loopLength": Double(source.loopLength) / max(1, source.format.sampleRate)
        ])
    }
    
    private func playChannel(id: Int, loop: Bool, offset: Double, volume: Float?, pitch: Float?, pan: Float?) {
        if let se = seChannels[id] {
            playSEChannel(se, loop: loop, volume: volume, pitch: pitch, pan: pan)
            return
        }
        guard let channel = channels[id] else { return }
        do {
            try ensureEngineRunning()
        } catch {
            emit(id: id, event: "error", payload: ["message": "音频引擎启动失败: \(error.localizedDescription)"])
            return
        }
        channel.cancelFade()
        channel.generation &+= 1
        channel.playerNode.stop()
        channel.scheduledBuffers = 0
        channel.reachedEOF = false
        channel.loop = loop
        if let volume { channel.volume = max(0, min(1, volume)) }
        if let pitch { channel.pitch = max(0.25, min(4.0, pitch)) }
        if let pan { channel.pan = max(-1, min(1, pan)) }
        channel.playerNode.volume = channel.volume
        channel.playerNode.pan = channel.pan
        channel.varispeedNode.rate = channel.pitch
        
        let sampleOffset = UInt32(max(0, offset * channel.source.format.sampleRate))
        let clampedOffset = channel.source.totalFrames > 0 ? min(sampleOffset, channel.source.totalFrames - 1) : 0
        _ = channel.source.seek(to: clampedOffset)
        
        channel.isPlaying = true
        channel.scheduleNextChunks(queue: queue) { [weak self] finishedId in
            self?.emit(id: finishedId, event: "ended", payload: [:])
        }
        if !isHostPaused {
            channel.playerNode.play()
            applyPendingFades(for: channel)
        } else {
            channel.isPausedByHost = true
        }
    }

    private func applyPendingFades(for channel: StreamChannel) {
        if let pendingTo = channel.pendingFadeTo {
            channel.pendingFadeTo = nil
            channel.pendingFadeIn = nil
            fadeChannel(id: channel.id, toVolume: pendingTo.target, fromZero: false, duration: pendingTo.duration, stopOnFinish: false)
        } else if let pendingFade = channel.pendingFadeIn {
            channel.pendingFadeIn = nil
            fadeChannel(id: channel.id, toVolume: nil, fromZero: true, duration: pendingFade, stopOnFinish: false)
        }
    }
    
    private func playSEChannel(_ se: SEChannel, loop: Bool, volume: Float?, pitch: Float?, pan: Float?) {
        guard !isHostPaused else { return }
        do {
            try ensureSEPoolReady()
            try ensureEngineRunning()
        } catch {
            emit(id: se.id, event: "error", payload: ["message": "音效启动失败 \(se.displayName)：\(error.localizedDescription)"])
            return
        }
        if let volume { se.volume = max(0, min(1, volume)) }
        if let pitch { se.pitch = max(0.25, min(4.0, pitch)) }
        if let pan { se.pan = max(-1, min(1, pan)) }

        // 若该 SE 已占着槽位，先停掉；否则优先挑空闲槽位，满载时复用最早发声的槽位
        let slotIdx: Int
        if let existing = se.activeSlotIndex, existing < sePool.count, sePool[existing].ownerChannelId == se.id {
            slotIdx = existing
        } else if let freeIdx = sePool.firstIndex(where: { !$0.isBusy }) {
            slotIdx = freeIdx
        } else {
            slotIdx = sePool.enumerated().min(by: { $0.element.startedAt < $1.element.startedAt })?.offset ?? 0
        }
        let slot = sePool[slotIdx]
        if let prevOwner = slot.ownerChannelId, prevOwner != se.id, let prevSE = seChannels[prevOwner] {
            prevSE.isPlaying = false
            prevSE.activeSlotIndex = nil
            emit(id: prevOwner, event: "ended", payload: [:])
        }
        slot.generation &+= 1
        let gen = slot.generation
        seSlotSeq &+= 1
        slot.startedAt = seSlotSeq
        slot.ownerChannelId = se.id
        slot.isBusy = true
        slot.playerNode.stop()
        slot.playerNode.volume = se.volume
        slot.playerNode.pan = se.pan
        slot.varispeedNode.rate = se.pitch
        se.activeSlotIndex = slotIdx
        se.activeSlotGen = gen
        se.isPlaying = true

        let options: AVAudioPlayerNodeBufferOptions = loop ? [.loops] : []
        slot.playerNode.scheduleBuffer(se.pcmBuffer, at: nil, options: options) { [weak self] in
            self?.queue.async {
                guard let self, slotIdx < self.sePool.count else { return }
                let s = self.sePool[slotIdx]
                guard s.generation == gen else { return }
                s.isBusy = false
                s.ownerChannelId = nil
                if let cur = self.seChannels[se.id], cur.activeSlotIndex == slotIdx, cur.activeSlotGen == gen {
                    cur.isPlaying = false
                    cur.activeSlotIndex = nil
                }
                self.emit(id: se.id, event: "ended", payload: [:])
            }
        }
        slot.playerNode.play()
    }

    private func stopSEChannel(_ se: SEChannel) {
        se.isPlaying = false
        if let idx = se.activeSlotIndex, idx < sePool.count {
            let slot = sePool[idx]
            if slot.ownerChannelId == se.id && slot.generation == se.activeSlotGen {
                slot.generation &+= 1
                slot.isBusy = false
                slot.ownerChannelId = nil
                slot.playerNode.stop()
            }
        }
        se.activeSlotIndex = nil
    }

    private func stopChannel(id: Int) {
        if let se = seChannels[id] {
            stopSEChannel(se)
            return
        }
        guard let channel = channels[id] else { return }
        channel.cancelFade()
        channel.generation &+= 1
        channel.isPlaying = false
        channel.isPausedByHost = false
        channel.scheduledBuffers = 0
        channel.playerNode.stop()
    }
    
    private func destroyChannel(id: Int) {
        if let se = seChannels.removeValue(forKey: id) {
            stopSEChannel(se)
            return
        }
        guard let channel = channels.removeValue(forKey: id) else { return }
        channel.cancelFade()
        channel.generation &+= 1
        channel.isPlaying = false
        channel.playerNode.stop()
        engine.detach(channel.playerNode)
        engine.detach(channel.varispeedNode)
        channel.source.close()
    }
    
    private func stopAllChannels() {
        for id in Array(channels.keys) {
            destroyChannel(id: id)
        }
        seChannels.removeAll()
        for slot in sePool {
            slot.generation &+= 1
            slot.isBusy = false
            slot.ownerChannelId = nil
            slot.playerNode.stop()
            engine.detach(slot.playerNode)
            engine.detach(slot.varispeedNode)
        }
        sePool.removeAll()
        seCache.removeAll()
        seCacheOrder.removeAll()
        if engine.isRunning {
            engine.stop()
        }
        isEngineStarted = false
        isSessionConfigured = false
        isHostPaused = false
    }
    
    private func setVolume(id: Int, volume: Float) {
        let clamped = max(0, min(1, volume))
        if let se = seChannels[id] {
            se.volume = clamped
            if let idx = se.activeSlotIndex, idx < sePool.count, sePool[idx].ownerChannelId == id {
                sePool[idx].playerNode.volume = clamped
            }
            return
        }
        guard let channel = channels[id] else { return }
        channel.volume = clamped
        if channel.fadeTimer == nil {
            channel.playerNode.volume = clamped
        }
    }
    
    private func setPitch(id: Int, pitch: Float) {
        let clamped = max(0.25, min(4.0, pitch))
        if let se = seChannels[id] {
            se.pitch = clamped
            if let idx = se.activeSlotIndex, idx < sePool.count, sePool[idx].ownerChannelId == id {
                sePool[idx].varispeedNode.rate = clamped
            }
            return
        }
        guard let channel = channels[id] else { return }
        channel.pitch = clamped
        channel.varispeedNode.rate = clamped
    }
    
    private func setPan(id: Int, pan: Float) {
        let clamped = max(-1, min(1, pan))
        if let se = seChannels[id] {
            se.pan = clamped
            if let idx = se.activeSlotIndex, idx < sePool.count, sePool[idx].ownerChannelId == id {
                sePool[idx].playerNode.pan = clamped
            }
            return
        }
        guard let channel = channels[id] else { return }
        channel.pan = clamped
        channel.playerNode.pan = clamped
    }
    
    private func setMasterVolume(_ volume: Float) {
        masterVolume = max(0, min(1, volume))
        engine.mainMixerNode.outputVolume = masterVolume
    }

    private func fadeChannel(id: Int, toVolume: Float?, fromZero: Bool, duration: Double, stopOnFinish: Bool) {
        guard let channel = channels[id] else { return }
        // 若尚未开始播放或宿主暂停中，记录待执行的淡入/目标音量渐变，避免被跳过导致永久静音（如 OcRam_Audio_EX）
        if !channel.isPlaying || isHostPaused {
            if let target = toVolume, !stopOnFinish {
                channel.pendingFadeTo = (target: max(0, min(1, target)), duration: duration)
                channel.pendingFadeIn = nil
            } else if fromZero && !stopOnFinish {
                channel.pendingFadeIn = duration
            }
            return
        }
        channel.cancelFade()
        let target = toVolume ?? channel.volume
        if let explicitTarget = toVolume, !stopOnFinish {
            channel.volume = max(0, min(1, explicitTarget))
        }
        if duration <= 0.02 {
            channel.playerNode.volume = target
            if stopOnFinish { stopChannel(id: id) }
            return
        }
        let startVolume: Float = fromZero ? 0.0 : channel.playerNode.volume
        if fromZero { channel.playerNode.volume = 0.0 }
        let stepInterval = 0.03
        let totalSteps = max(1, Int(duration / stepInterval))
        var currentStep = 0
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + stepInterval, repeating: stepInterval)
        timer.setEventHandler { [weak self, weak channel] in
            guard let self, let channel, channel.isPlaying else {
                timer.cancel()
                return
            }
            currentStep += 1
            let progress = min(1.0, Float(currentStep) / Float(totalSteps))
            channel.playerNode.volume = startVolume + (target - startVolume) * progress
            if currentStep >= totalSteps {
                channel.cancelFade()
                if stopOnFinish {
                    self.stopChannel(id: id)
                }
            }
        }
        channel.fadeTimer = timer
        timer.resume()
    }
    
    private func restartEngineForActiveStreams() -> Bool {
        guard !channels.isEmpty else { return false }
        do {
            try ensureEngineRunning()
            return true
        } catch {
            for channel in channels.values where channel.isPlaying {
                let position = channel.currentPositionSeconds
                channel.isPlaying = false
                emit(id: channel.id, event: "error", payload: [
                    "message": "音频恢复失败 \(channel.displayName)：\(error.localizedDescription)",
                    "offset": position
                ])
            }
            return false
        }
    }

    private func setHostPaused(_ paused: Bool) {
        guard isHostPaused != paused else { return }
        isHostPaused = paused
        if paused {
            for channel in channels.values where channel.isPlaying {
                channel.isPausedByHost = true
                channel.playerNode.pause()
            }
            for se in seChannels.values where se.isPlaying {
                stopSEChannel(se)
            }
            if engine.isRunning { engine.pause() }
        } else {
            guard restartEngineForActiveStreams() else { return }
            for channel in channels.values where channel.isPlaying && channel.isPausedByHost {
                channel.isPausedByHost = false
                channel.playerNode.play()
                applyPendingFades(for: channel)
            }
        }
    }
    
    @objc private func handleInterruption(_ notification: Notification) {
        guard let info = notification.userInfo,
              let typeVal = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeVal) else { return }
        queue.async { [weak self] in
            guard let self else { return }
            if type == .began {
                for channel in self.channels.values where channel.isPlaying {
                    channel.playerNode.pause()
                }
            } else if type == .ended && !self.isHostPaused {
                guard self.restartEngineForActiveStreams() else { return }
                for channel in self.channels.values where channel.isPlaying {
                    channel.playerNode.play()
                }
            }
        }
    }
    
    @objc private func handleEngineConfigChange(_ notification: Notification) {
        queue.async { [weak self] in
            guard let self, !self.isHostPaused, !self.channels.isEmpty else { return }
            guard self.restartEngineForActiveStreams() else { return }
            for channel in self.channels.values where channel.isPlaying && !channel.playerNode.isPlaying {
                channel.playerNode.play()
            }
        }
    }
    
    private func emit(id: Int, event: String, payload: [String: Any]) {
        DispatchQueue.main.async { [weak self] in
            self?.onEvent?(id, event, payload)
        }
    }
}
