import SwiftUI
import WebKit

// Notify the page after rotation/layout settles, not at an intermediate size.
final class GameViewportWebView: WKWebView {
    var onWindowChange: (() -> Void)?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        onWindowChange?()
    }

    private var previousSize: CGSize = .zero
    private var resizeWork: DispatchWorkItem?

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 0, bounds.height > 0, bounds.size != previousSize else { return }
        previousSize = bounds.size
        resizeWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.evaluateJavaScript("window.__emuRefreshViewport?.()", completionHandler: nil)
        }
        resizeWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: work)
    }
}

/// 经过特化配置的高性能游戏 WebKit 容器（全面集成 OGG 软解内核、WebAudio 激活层与 原生磁盘存档桥接）
struct GameWebView: UIViewRepresentable {
    let url: URL
    @Binding var webView: WKWebView?
    var isGameVisible = true
    @Binding var processTerminated: Bool
    
    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        // Preserve pending-write journals and legacy browser saves across sessions.
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        
        let preferences = WKWebpagePreferences()
        preferences.allowsContentJavaScript = true
        configuration.defaultWebpagePreferences = preferences
        
        // Runtime and save snapshot are installed together before navigation below.
        // MARK: - 注入 1：在 DOM 加载最早阶段注入 stbvorbis 软解内核
        let vorbisScript = WKUserScript(source: EmuScriptAssets.stbvorbisScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        configuration.userContentController.addUserScript(vorbisScript)
        
        // MARK: - 注入 2：AudioContext 解码补丁与 canPlayType 声明
        let audioCompatSource = """
        (function() {
            // 1. Hook HTML5 Audio canPlayType 声明支持 OGG Vorbis
            if (window.HTMLAudioElement && window.HTMLAudioElement.prototype) {
                const origCanPlay = window.HTMLAudioElement.prototype.canPlayType;
                window.HTMLAudioElement.prototype.canPlayType = function(type) {
                    if (type && (type.includes('audio/ogg') || type.includes('vorbis'))) {
                        return 'probably';
                    }
                    return origCanPlay.call(this, type);
                };
            }
            
            // 2. 检测 ArrayBuffer 是否为 OGG 容器 (前 4 字节为 "OggS")
            function isOggBuffer(buf) {
                if (!buf || buf.byteLength < 4) return false;
                try {
                    const v = new Uint8Array(buf, 0, 4);
                    return v[0] === 0x4F && v[1] === 0x67 && v[2] === 0x67 && v[3] === 0x53;
                } catch(e) {
                    return false;
                }
            }
            
            // 3. AudioContext decodeAudioData 智能分流解码：
            // 对于 OGG 文件直接使用 stbvorbis 软解，并通过串行队列排队解码，防止同一帧并发多段语音/SE 叠加撑爆 WASM 堆
            let oggDecodeQueue = Promise.resolve();
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (AudioCtx && AudioCtx.prototype) {
                const origDecode = AudioCtx.prototype.decodeAudioData;
                AudioCtx.prototype.decodeAudioData = function(buffer, success, error) {
                    const self = this;
                    return new Promise((resolve, reject) => {
                        let settled = false;
                        const timer = setTimeout(() => fallbackSilent(new Error('音频解码超时')), 15000);
                        const complete = (decoded) => {
                            if (settled) return;
                            settled = true;
                            clearTimeout(timer);
                            resolve(decoded);
                            if (success) success(decoded);
                        };
                        const fallbackSilent = (err) => {
                            if (settled) return;
                            console.warn('[Emu Audio] 音频解码失败，使用静音:', err);
                            try {
                                const rate = self.sampleRate || 44100;
                                complete(self.createBuffer(2, Math.max(1, Math.floor(rate * 0.1)), rate));
                            } catch (failure) {
                                settled = true;
                                clearTimeout(timer);
                                reject(failure);
                                if (error) error(failure);
                            }
                        };
                        if (isOggBuffer(buffer) && window.stbvorbis && window.stbvorbis.decode) {
                            try {
                                // 保留 slice 副本：worker 用 transfer 发走入参并 detach，
                                // 传原始 buffer 会导致调用方手里的 buffer 被剥离（曾因此出过损坏/静音问题）。
                                const copy = buffer.slice(0);
                                const runDecode = () => Promise.resolve(window.stbvorbis.decode(copy)).then(result => {
                                    if (settled) {
                                        if (result && Array.isArray(result.data)) result.data.length = 0;
                                        return;
                                    }
                                    const audioBuf = self.createBuffer(result.data.length, result.data[0].length, result.sampleRate);
                                    for (let i = 0; i < result.data.length; i++) {
                                        if (audioBuf.copyToChannel) audioBuf.copyToChannel(result.data[i], i);
                                        else audioBuf.getChannelData(i).set(result.data[i]);
                                        result.data[i] = null;
                                    }
                                    result.data.length = 0;
                                    complete(audioBuf);
                                }).catch(fallbackSilent);
                                oggDecodeQueue = oggDecodeQueue.then(runDecode, runDecode);
                            } catch (err) { fallbackSilent(err); }
                            return;
                        }
                        try {
                            const decoding = origDecode.call(self, buffer, complete, fallbackSilent);
                            // WebKit may return a Promise in addition to invoking callbacks.
                            if (decoding && decoding.catch) decoding.catch(fallbackSilent);
                        } catch (err) { fallbackSilent(err); }
                    });
                };
            }
        })();
        """
        let audioScript = WKUserScript(source: audioCompatSource, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        configuration.userContentController.addUserScript(audioScript)
        
        // MARK: - 注入 3：全局手势监听自动解锁 WebAudio
        let unlockScriptSource = """
        (function() {
            const unlockAudio = () => {
                const ctx = (window.WebAudio && window.WebAudio._context) ||
                            (window.AudioManager && window.AudioManager._context) ||
                            (window.SoundManager && window.SoundManager._context);
                if (ctx && ctx.state === 'suspended') {
                    ctx.resume().catch(error => console.warn("音频激活未完成: " + (error.name || "Error") + ": " + error.message));
                }
            };
            ['touchstart', 'touchend', 'click', 'pointerdown'].forEach(evt => {
                window.addEventListener(evt, unlockAudio, { passive: true });
                document.addEventListener(evt, unlockAudio, { passive: true });
            });
        })();
        """
        let unlockScript = WKUserScript(source: unlockScriptSource, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        configuration.userContentController.addUserScript(unlockScript)
        
        configuration.userContentController.add(context.coordinator, name: "emuLog")
        configuration.userContentController.add(context.coordinator, name: "emuAudio")
        configuration.userContentController.add(context.coordinator, name: "emuTelemetry")
        
        let webView = GameViewportWebView(frame: .zero, configuration: configuration)
        webView.backgroundColor = .black
        webView.isOpaque = false
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.navigationDelegate = context.coordinator
        
        DispatchQueue.main.async {
            self.webView = webView
        }
        
        // Keep our own Swift array. WebKit's userScripts getter may bridge its
        // mutable backing array; re-adding while iterating that view grows it forever.
        context.coordinator.baseScripts = [vorbisScript, audioScript, unlockScript]
        context.coordinator.webView = webView
        webView.onWindowChange = { [weak coordinator = context.coordinator] in coordinator?.syncPlayback() }
        do {
            guard let runtimeURL = Bundle.main.url(forResource: "GameRuntime", withExtension: "js") else {
                throw CocoaError(.fileNoSuchFile)
            }
            context.coordinator.runtime = try String(contentsOf: runtimeURL, encoding: .utf8)
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
        } catch {
            GameLogManager.shared.log("启动脚本读取失败: \(error.localizedDescription)", level: .error)
        }

        return webView
    }
    
    func updateUIView(_ uiView: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.webView = uiView
        context.coordinator.syncPlayback()
    }
    
    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        coordinator.isActive = false
        coordinator.hideWorkItem?.cancel()
        coordinator.invalidateTimers()
        NotificationCenter.default.removeObserver(coordinator)
        uiView.stopLoading()
        uiView.navigationDelegate = nil
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "emuLog")
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "emuAudio")
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "emuTelemetry")
        NativeAudioEngine.shared.stopAll()
        NativeAudioEngine.shared.onEvent = nil
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }
    
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        var parent: GameWebView
        weak var webView: WKWebView?
        var isActive = true
        var hideWorkItem: DispatchWorkItem?
        var baseScripts: [WKUserScript] = []
        var runtime = ""
        private var navigationGeneration = 0
        private var lastPaused: Bool?
        private var freeMemoryTimer: Timer?
        private var memoryWarningCount = 0
        private var lastMemoryWarningAt: Date?

        func syncPlayback(force: Bool = false) {
            guard isActive, !parent.processTerminated, let webView = webView else { return }
            let hasWindow = webView.window != nil
            let active = webView.window?.windowScene?.activationState == .foregroundActive
            let paused = !parent.isGameVisible || (hasWindow && !active)
            guard force || lastPaused != paused else { return }
            lastPaused = paused
            NativeAudioEngine.shared.setPaused(paused)
            webView.evaluateJavaScript("window.__emuSetPaused?.(\(paused ? "true" : "false")); true") { [weak self] _, error in
                guard let self = self, self.isActive else { return }
                if let error = error {
                    self.lastPaused = nil
                    GameLogManager.shared.log("游戏暂停/恢复请求失败：\(error.localizedDescription)", level: .warning)
                }
            }
        }

        @objc private func sceneStateChanged(_ notification: Notification) {
            if let scene = notification.object as? UIScene, let own = webView?.window?.windowScene, scene !== own { return }
            DispatchQueue.main.async { [weak self] in self?.syncPlayback() }
        }
        
        init(_ parent: GameWebView) {
            self.parent = parent
            super.init()
            for name in [UIScene.didActivateNotification, UIScene.willDeactivateNotification, UIScene.didEnterBackgroundNotification, UIApplication.didBecomeActiveNotification] {
                NotificationCenter.default.addObserver(self, selector: #selector(sceneStateChanged(_:)), name: name, object: nil)
            }
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(handleMemoryWarning),
                name: UIApplication.didReceiveMemoryWarningNotification,
                object: nil
            )
            // 每 5 秒把整机可用内存喂给页面，供 JS 内存管家分档参考。
            freeMemoryTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
                self?.reportFreeMemory()
            }
            NativeAudioEngine.shared.onEvent = { [weak self] id, event, payload in
                guard let self, self.isActive, let webView = self.webView else { return }
                if let data = try? JSONSerialization.data(withJSONObject: payload),
                   let json = String(data: data, encoding: .utf8) {
                    webView.evaluateJavaScript("window.__emuNativeAudioEvent?.(\(id), \(String(reflecting: event)), \(json));", completionHandler: nil)
                }
            }
        }
        
        deinit {
            invalidateTimers()
            NotificationCenter.default.removeObserver(self)
        }

        func invalidateTimers() {
            freeMemoryTimer?.invalidate()
            freeMemoryTimer = nil
        }
        
        @objc private func handleMemoryWarning() {
            guard isActive else { return }
            memoryWarningCount += 1
            lastMemoryWarningAt = Date()
            URLCache.shared.removeAllCachedResponses()
            GameLogManager.shared.log("收到系统内存警告，正在请求缓存清理及占用诊断", level: .warning)
            webView?.evaluateJavaScript("window.stbvorbis?.terminateIdle?.(); window.__emuPurgeMemory?.(true)") { _, error in
                if let error = error {
                    GameLogManager.shared.log("内存清理请求未完成：\(error.localizedDescription)", level: .warning)
                }
            }
        }

        /// 把整机可用内存（MB）写进页面，供 JS 内存管家分档参考。
        /// 注意：os_proc_available_memory 是 App 进程在触碰 Jetsam 线前的剩余配额，
        /// 不是 WebContent 进程的真实占用，只能作压力信号，不能当真值用。
        /// 这里直接用静态 provider，不走 logDiagnostics，避免每 5 秒刷一条日志。
        private func reportFreeMemory() {
            guard isActive, let webView = webView else { return }
            let bytes = MemoryDiagnostics.defaultAvailableMemoryProvider()
            guard bytes > 0 else { return }
            let mb = Int(Double(bytes) / (1024 * 1024))
            webView.evaluateJavaScript("window.__emuFreeMemoryMB = \(mb);", completionHandler: nil)
        }
        
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard isActive else { return }
            if message.name == "emuAudio", let dict = message.body as? [String: Any] {
                NativeAudioEngine.shared.handleMessage(dict)
                return
            }
            if message.name == "emuTelemetry", let dict = message.body as? [String: Any] {
                guard message.frameInfo.isMainFrame, !parent.processTerminated else { return }
                GameLogManager.shared.updateWebKitTelemetry(
                    summary: dict["summary"] as? String,
                    phase: dict["phase"] as? String
                )
                return
            }
            if message.name == "emuLog", let dict = message.body as? [String: Any] {
                let levelStr = dict["level"] as? String ?? "info"
                let msg = dict["message"] as? String ?? ""
                
                if levelStr == "ready" || levelStr == "pageReady" {
                    GameLogManager.shared.isGameReady = true
                    GameLogManager.shared.preserveStartupLogs()
                    GameLogManager.shared.log("🎮 \(msg)", level: .success)
                    hideWorkItem?.cancel()
                    let work = DispatchWorkItem { [weak self] in
                        guard self?.isActive == true, GameLogManager.shared.errorCount == 0, !GameLogManager.shared.manuallyOpened else { return }
                        withAnimation(.easeOut(duration: 0.6)) {
                            GameLogManager.shared.isVisible = false
                        }
                    }
                    hideWorkItem = work
                    DispatchQueue.main.asyncAfter(deadline: .now() + 2, execute: work)
                } else {
                    let level: GameLogManager.LogItem.Level
                    switch levelStr {
                    case "error": level = .error
                    case "warning": level = .warning
                    case "success": level = .success
                    case "server": level = .server
                    default: level = .info
                    }
                    if level == .error {
                        hideWorkItem?.cancel()
                        GameLogManager.shared.isVisible = true
                    }
                    GameLogManager.shared.log(msg, level: level)
                }
            }
        }
        
        // Refresh on reload as well: reusing the original snapshot would resurrect
        // old saves after successful writes have already cleared the local journal.
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard isActive else { decisionHandler(.cancel); return }
            guard navigationAction.targetFrame?.isMainFrame != false else {
                decisionHandler(.allow)
                return
            }
            guard let target = navigationAction.request.url,
                  target.scheme == parent.url.scheme, target.host == parent.url.host,
                  target.port == parent.url.port else {
                GameLogManager.shared.log("已阻止游戏页面跳转到外部地址", level: .warning)
                decisionHandler(.cancel)
                return
            }
            navigationGeneration += 1
            let generation = navigationGeneration
            hideWorkItem?.cancel()
            NativeAudioEngine.shared.stopAll()
            GameLogManager.shared.isGameReady = false
            GameLogManager.shared.isVisible = true
            let prepareSnapshot = { [weak self, weak webView] in
                guard let self = self, let webView = webView, self.isActive,
                      self.navigationGeneration == generation else {
                    decisionHandler(.cancel)
                    return
                }
                LocalGameServer.shared.loadBootstrap { [weak self, weak webView] result in
                    guard let self = self, let webView = webView, self.isActive,
                          self.navigationGeneration == generation else {
                        decisionHandler(.cancel)
                        return
                    }
                    do {
                        let data = try result.get()
                        let memoryReport = MemoryDiagnostics.shared.logDiagnostics()
                        let memoryFlag = "window.__emuIncreasedMemoryLimit = \(memoryReport.hasIncreasedMemoryEntitlement ? "true" : "false");\n"
                        // 元信息很小，直接以 JSON 注入；不再走 base64+atob，避免大字符串
                        // 在 web 进程内的瞬时内存峰值。顺手转义 </ 防止脚本截断。
                        let json = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "</", with: "<\\/")
                        let bootstrap = memoryFlag + "window.__emuBootstrap = \(json);\n"
                        let controller = webView.configuration.userContentController
                        controller.removeAllUserScripts()
                        // Logging/runtime first, so failures in later compatibility scripts are captured.
                        controller.addUserScript(WKUserScript(source: bootstrap + self.runtime,
                            injectionTime: .atDocumentStart, forMainFrameOnly: true))
                        self.baseScripts.forEach { controller.addUserScript($0) }
                        decisionHandler(.allow)
                    } catch {
                        GameLogManager.shared.log("存档初始化失败，已停止启动: \(error.localizedDescription)", level: .error)
                        decisionHandler(.cancel)
                    }
                }
            }
            // There is no JavaScript document to flush on first navigation.
            if let current = webView.url, current.scheme == parent.url.scheme,
               current.host == parent.url.host {
                webView.callAsyncJavaScript("if (window.__emuFlushSaves) { await window.__emuFlushSaves(); } return true;",
                                            arguments: [:], in: nil, in: .page) { _ in prepareSnapshot() }
            } else {
                prepareSnapshot()
            }
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            lastPaused = nil
            GameLogManager.shared.clearWebKitTelemetry()
            memoryWarningCount = 0
            lastMemoryWarningAt = nil
            GameLogManager.shared.log("正在请求 index.html 网页入口...", level: .server)
        }
        
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            GameLogManager.shared.log("网页加载完成，等待游戏场景就绪...", level: .success)
            syncPlayback(force: true)
        }
        
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            guard isActive else { return }
            hideWorkItem?.cancel()
            lastPaused = nil
            NativeAudioEngine.shared.stopAll()
            parent.processTerminated = true
            GameLogManager.shared.isGameReady = false
            let report = MemoryDiagnostics.shared.generateReport()
            GameLogManager.shared.recordWebKitTermination(
                memoryWarningCount: memoryWarningCount,
                lastMemoryWarningAt: lastMemoryWarningAt,
                memoryLine: report.formattedLogString
            )
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            GameLogManager.shared.log("网页渲染中断: \(error.localizedDescription)", level: .error)
        }
        
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            GameLogManager.shared.log("无法连接本地服务: \(error.localizedDescription)", level: .error)
        }
    }
}
