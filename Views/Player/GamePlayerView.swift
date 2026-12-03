import SwiftUI
import WebKit

/// 游戏全屏主界面：整合本地流媒体服务器、WebKit 画布与次世代悬浮控制器
struct GamePlayerView: View {
    let game: Game
    let isPresented: Bool
    let closeRequest: Int
    let onDismiss: () -> Void
    let onClose: () -> Void
    @State private var hasLaunched = false
    @State private var awakeOwner = UUID()
    @State private var isClosing = false
    @State private var processTerminated = false
    @State private var showTerminationAlert = false
    @State private var copiedCrashSummary = false
    @AppStorage("showPerformanceMonitor") private var showPerformanceMonitor = false
    
    @State private var webView: WKWebView? = nil
    @ObservedObject private var server = LocalGameServer.shared
    @State private var errorMessage: String? = nil
    @State private var didCleanup = false
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("gameOrientation") private var gameOrientation = "auto"
    @AppStorage("keepScreenAwake") private var keepScreenAwake = true
    @AppStorage("mirrorSavesToSource") private var mirrorSavesToSource = true
    
    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            
            if server.isRunning, let url = URL(string: "http://127.0.0.1:\(server.port)/index.html") {
                // 底层：游戏画面
                GameWebView(url: url, webView: $webView, isGameVisible: isPresented, processTerminated: $processTerminated)
                    .ignoresSafeArea()
                
                // 次层：流体玻璃虚拟控制器浮层
                VirtualControllerOverlay(gameTitle: game.title, webView: processTerminated ? nil : webView,
                    onExitGame: onDismiss, onCloseGame: exitGame, keepScreenAwake: $keepScreenAwake)
            } else if let error = errorMessage {
                VStack(spacing: 16) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 44))
                        .foregroundStyle(.yellow)
                    
                    Text("启动游戏失败")
                        .font(.headline)
                        .foregroundStyle(.white)
                    
                    Text(error)
                        .font(.subheadline)
                        .foregroundStyle(.white.opacity(0.6))
                        .multilineTextAlignment(.center)
                        .padding(.horizontal)
                    
                    Button("返回游戏库", action: onDismiss)
                        .buttonStyle(.borderedProminent)
                        .tint(.cyan)
                }
            } else {
                // 正在拉起服务与等待端口就绪
                VStack(spacing: 16) {
                    ProgressView()
                        .progressViewStyle(CircularProgressViewStyle(tint: .cyan))
                        .scaleEffect(1.2)
                    
                    Text("正在拉起本地流媒体内核...")
                        .font(.system(size: 14, weight: .medium, design: .rounded))
                        .foregroundStyle(.white.opacity(0.7))
                }
            }
            
            // 顶层：加载与运行实时日志终端浮层（充当实时极客进度条，可在进入场景后自动折叠）
            if showPerformanceMonitor && isPresented && !processTerminated, let webView = webView {
                GamePerformancePanel(webView: webView)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                    .padding(.top, 66)
                    .padding(.trailing, 16)
            }
            GameLogConsoleOverlay()

            // 当进程已终止且用户选择先查看日志时，在顶部保留轻量恢复横幅
            if processTerminated && !showTerminationAlert && isPresented {
                VStack {
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.yellow)
                        Text("WebKit 进程已中断")
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(.white)
                        Spacer()
                        Button(copiedCrashSummary ? "已复制" : "复制诊断") {
                            let text = GameLogManager.shared.lastCrashSummary ?? "无崩溃摘要"
                            UIPasteboard.general.string = text
                            copiedCrashSummary = true
                            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { copiedCrashSummary = false }
                        }
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.cyan)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(.ultraThinMaterial)
                        .clipShape(Capsule())

                        Button("重启") {
                            processTerminated = false
                            showTerminationAlert = false
                            GameLogManager.shared.log("用户选择重新启动游戏；请从游戏菜单读取已保存进度", level: .info)
                            webView?.reload()
                        }
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(.black)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Color.cyan)
                        .clipShape(Capsule())

                        Button("退出") { onDismiss() }
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(.white.opacity(0.9))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(.ultraThinMaterial)
                            .clipShape(Capsule())
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Color.black.opacity(0.82))
                    .clipShape(Capsule())
                    .overlay { Capsule().stroke(Color.yellow.opacity(0.5), lineWidth: 1) }
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                    Spacer()
                }
            }
        }
        .onAppear {
            if !hasLaunched { hasLaunched = true; launchGame() }
        }
        .onDisappear {
            cleanup()
        }
        .onReceive(server.$lastError) { message in
            if let message = message { errorMessage = message }
        }
        .onChange(of: gameOrientation) { _ in OrientationDelegate.apply(isPresented ? gameOrientation : "auto") }
        .onChange(of: keepScreenAwake) { _ in updateIdleTimer() }
        .onChange(of: scenePhase) { _ in updateIdleTimer() }
        .onChange(of: closeRequest) { _ in exitGame() }
        .onChange(of: isPresented) { _ in updatePresentation() }
        .onChange(of: webView) { _ in updatePresentation() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            DispatchQueue.main.async { updatePresentation() }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in
            ScreenAwakeController.shared.refresh()
        }
        .onChange(of: processTerminated) { terminated in
            if terminated && isPresented {
                showTerminationAlert = true
            }
        }
        .alert("游戏运行已中断", isPresented: $showTerminationAlert) {
            Button("查看崩溃日志") {
                showTerminationAlert = false
                GameLogManager.shared.openConsole()
            }
            Button("重新启动游戏") {
                processTerminated = false
                showTerminationAlert = false
                GameLogManager.shared.log("用户选择重新启动游戏；请从游戏菜单读取已保存进度", level: .info)
                webView?.reload()
            }
            Button("返回游戏库", role: .cancel) {
                showTerminationAlert = false
                onDismiss()
            }
        } message: {
            Text(GameLogManager.shared.lastCrashSummary ?? "WebKit 游戏进程已终止。可先点“查看崩溃日志”排查最后加载的资源与内存状态。")
        }
        .statusBarHidden(isPresented)
    }
    
    private func launchGame() {
        didCleanup = false
        errorMessage = nil
        // 保持屏幕常亮
        updateIdleTimer()
        
        guard let rootURL = GameLibraryManager.shared.getGameRootURL(for: game) else {
            let msg = "未找到游戏根目录或 index.html"
            errorMessage = msg
            GameLogManager.shared.log(msg, level: .error)
            return
        }
        
        let saveDirectory = game.isExternalStorage ? GameLibraryManager.privateSaveDirectory(for: game) : nil
        LocalGameServer.shared.start(serving: rootURL, saveDirectory: saveDirectory,
                                     mirrorSavesToSource: game.isExternalStorage && mirrorSavesToSource,
                                     securityScopedFolder: GameLibraryManager.shared.activeSecurityScopedURL) { result in
            guard !didCleanup else { return }
            if case .failure(let error) = result {
                let msg = "本地服务启动失败: \(error.localizedDescription)"
                errorMessage = msg
                GameLogManager.shared.log(msg, level: .error)
            }
        }
    }

    private func updateIdleTimer() {
        ScreenAwakeController.shared.update(owner: awakeOwner,
            enabled: !didCleanup && isPresented && keepScreenAwake)
    }

    private func updatePresentation() {
        updateIdleTimer()
        OrientationDelegate.apply(isPresented ? gameOrientation : "auto")
    }

    private func exitGame() {
        guard !isClosing else { return }
        isClosing = true
        if processTerminated { cleanup(); onClose(); return }
        guard let webView = webView else { cleanup(); onClose(); return }
        webView.callAsyncJavaScript("window.__emuSetPaused?.(true); window.__emuReleaseKeys?.(); if(window.__emuFlushSaves) await window.__emuFlushSaves(); return true;",
            arguments: [:], in: nil, in: .page) { _ in
                cleanup()
                onClose()
            }
    }
    
    private func cleanup() {
        guard !didCleanup else { return }
        didCleanup = true
        OrientationDelegate.apply("auto")
        LocalGameServer.shared.stop()
        GameLibraryManager.shared.releaseGameAccess()
        ScreenAwakeController.shared.update(owner: awakeOwner, enabled: false)
    }
}

private struct GamePerformancePanel: View {
    let webView: WKWebView
    @AppStorage("showPerformanceMonitor") private var visible = false
    @State private var summary = "正在采样…"
    @State private var minimized = false
    @State private var fps = "—"

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if minimized {
                Button { minimized = false } label: { Text("\(fps) FPS").fontWeight(.bold) }
                    .accessibilityLabel("展开性能监控，\(fps) FPS")
            } else {
                HStack {
                    Text("性能监控").fontWeight(.bold)
                    Spacer()
                    Button { minimized = true } label: {
                        Image(systemName: "chevron.up.circle.fill")
                    }
                    Button { visible = false } label: { Image(systemName: "xmark.circle.fill") }
                }
                Text(summary).textSelection(.enabled)
                Text("iOS 沙盒未开放 WebContent 进程总内存；上方为引擎内部 GPU 纹理、离屏画布、FBO 与贴图实时账本。")
                    .font(.system(size: 10))
                    .foregroundStyle(.white.opacity(0.7))
            }
        }
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(.white)
        .padding(10)
        .frame(width: minimized ? 80 : 272)
        .background(Color.black.opacity(0.85), in: RoundedRectangle(cornerRadius: 12))
        .task {
            while !Task.isCancelled {
                do {
                    let result = try await webView.evaluateJavaScript("window.__emuPerformance?.()")
                    if let data = result as? [String: Any] {
                        func value(_ key: String) -> String {
                            guard let value = data[key], !(value is NSNull) else { return "不支持" }
                            return String(describing: value)
                        }
                        fps = value("fps")
                        summary = "循环 FPS: \(value("fps"))  帧间隔: \(value("frameMs"))ms\nP95: \(value("p95Ms"))ms  >50ms: \(value("slowFrames"))\n场景: \(value("scene")) (\(value("renderer")))\nWebKit 估算: ~\(value("webkitEstMiB")) MiB\nGPU 纹理: \(value("gpuTextureCount")) 张 (~\(value("gpuTextureMiB")) MiB)\n滤镜 FBO: \(value("filterFboCount")) 个 (~\(value("filterFboMiB")) MiB)\n画布(含离屏): \(value("canvasCount")) 个 (~\(value("canvasMiB")) MiB)\n贴图缓存: \(value("imageCount")) 张 (~\(value("pixelMiB")) MiB, 锁\(value("reservedCount")))\n粒子: \(value("emitterCount")) 发射器 / \(value("particleCount")) 粒子\n字体: \(value("loadedFonts")) 个  待写存档: \(value("pendingWrites"))"
                    }
                    try await Task.sleep(nanoseconds: 1_000_000_000)
                } catch {
                    if Task.isCancelled { break }
                    fps = "—"
                    summary = "采样暂不可用：\(error.localizedDescription)"
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                }
            }
        }
        .onDisappear {
            webView.evaluateJavaScript("window.__emuStopPerformance?.()", completionHandler: nil)
        }
    }
}
