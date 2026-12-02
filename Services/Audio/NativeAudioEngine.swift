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
            guard let f = try? AVAudioFile(forReading: fileURL) else {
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
    
    // MARK: - JS Bridge 指令入口
    
    func handleMessage(_ body: [String: Any]) {
        guard let action = body["action"] as? String else { return }
        let id = body["id"] as? Int ?? 0
        queue.async { [weak self] in
            guard let self else { return }
            switch action {
            case "load":
                let urlPath = body["url"] as? String ?? ""
                self.loadChannel(id: id, relativeURL: urlPath)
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
    
    private func loadChannel(id: Int, relativeURL: String) {
        destroyChannel(id: id)
        guard let source = openAudioSource(relativeURL: relativeURL) else {
            emit(id: id, event: "error", payload: ["message": "原生音频无法打开: \(relativeURL)"])
            return
        }
        let channel = StreamChannel(id: id, displayName: relativeURL, source: source)
        // 先配置 AVAudioSession 再挂载节点，避免首次 play() 切换 category 触发 ConfigurationChange 掐断引擎
        try? configureAudioSessionIfNeeded()
        engine.attach(channel.playerNode)
        engine.attach(channel.varispeedNode)
        engine.connect(channel.playerNode, to: channel.varispeedNode, format: source.format)
        // 连到 mainMixerNode 时传 nil，让 CoreAudio 自动做采样率与单/双声道混音适配
        engine.connect(channel.varispeedNode, to: engine.mainMixerNode, format: nil)
        channels[id] = channel
        emit(id: id, event: "ready", payload: [
            "duration": channel.durationSeconds,
            "sampleRate": source.format.sampleRate,
            "loopStart": Double(source.loopStart) / max(1, source.format.sampleRate),
            "loopLength": Double(source.loopLength) / max(1, source.format.sampleRate)
        ])
    }
    
    private func playChannel(id: Int, loop: Bool, offset: Double, volume: Float?, pitch: Float?, pan: Float?) {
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
    
    private func stopChannel(id: Int) {
        guard let channel = channels[id] else { return }
        channel.cancelFade()
        channel.generation &+= 1
        channel.isPlaying = false
        channel.isPausedByHost = false
        channel.scheduledBuffers = 0
        channel.playerNode.stop()
    }
    
    private func destroyChannel(id: Int) {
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
        if engine.isRunning {
            engine.stop()
        }
        isEngineStarted = false
        isSessionConfigured = false
        isHostPaused = false
    }
    
    private func setVolume(id: Int, volume: Float) {
        guard let channel = channels[id] else { return }
        let clamped = max(0, min(1, volume))
        channel.volume = clamped
        if channel.fadeTimer == nil {
            channel.playerNode.volume = clamped
        }
    }
    
    private func setPitch(id: Int, pitch: Float) {
        guard let channel = channels[id] else { return }
        let clamped = max(0.25, min(4.0, pitch))
        channel.pitch = clamped
        channel.varispeedNode.rate = clamped
    }
    
    private func setPan(id: Int, pan: Float) {
        guard let channel = channels[id] else { return }
        let clamped = max(-1, min(1, pan))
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
    
    private func setHostPaused(_ paused: Bool) {
        guard isHostPaused != paused else { return }
        isHostPaused = paused
        if paused {
            for channel in channels.values where channel.isPlaying {
                channel.isPausedByHost = true
                channel.playerNode.pause()
            }
            if engine.isRunning { engine.pause() }
        } else {
            if !channels.isEmpty {
                try? ensureEngineRunning()
            }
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
                try? self.ensureEngineRunning()
                for channel in self.channels.values where channel.isPlaying {
                    channel.playerNode.play()
                }
            }
        }
    }
    
    @objc private func handleEngineConfigChange(_ notification: Notification) {
        queue.async { [weak self] in
            guard let self, !self.isHostPaused, !self.channels.isEmpty else { return }
            try? self.ensureEngineRunning()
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
