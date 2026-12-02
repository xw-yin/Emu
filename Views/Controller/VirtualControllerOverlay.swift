import SwiftUI
import WebKit

/// 次世代流体玻璃虚拟控制器浮层（支持全按键自定义与屏幕自由拖拽）
struct VirtualControllerOverlay: View {
    let gameTitle: String
    weak var webView: WKWebView?
    let onExitGame: () -> Void
    let onCloseGame: () -> Void
    @State private var confirmClose = false
    @State private var toolbarCollapsed = false
    @State private var dpadDragStart: CGPoint?
    @State private var actionDragStart: [UUID: CGPoint] = [:]
    @AppStorage("showPerformanceMonitor") private var showPerformanceMonitor = false
    @AppStorage("gameOrientation") private var gameOrientation = "auto"
    
    @Environment(\.scenePhase) private var scenePhase
    @Binding var keepScreenAwake: Bool
    @State private var profile: GameKeyProfile = .actionRPG
    @AppStorage("controllerOpacity") private var controllerOpacity: Double = 0.78
    @AppStorage("controllerScale") private var controllerScale: Double = 1.0
    @AppStorage("controller8WayDpad") private var enable8WayDpad: Bool = false
    @AppStorage("controllerMinimalStyle") private var minimalStyle: Bool = false
    @AppStorage("controllerAutoDim") private var autoDimEnabled: Bool = true
    @State private var isAutoDimmed: Bool = false
    @State private var idleDimWorkItem: DispatchWorkItem?
    @State private var keyResetSignal: Int = 0
    @State private var showKeymapSheet: Bool = false
    @State private var isLayoutEditMode: Bool = false
    @State private var isFastForwardActive: Bool = false
    @AppStorage("isVirtualControllerHidden") private var isControllerHidden: Bool = false

    private var effectiveOpacity: Double {
        if isControllerHidden { return 0 }
        if isLayoutEditMode || !autoDimEnabled || !isAutoDimmed {
            return controllerOpacity
        }
        return max(0.18, controllerOpacity * 0.42)
    }
    
    var body: some View {
        GeometryReader { proxy in
            let isPortrait = proxy.size.height > proxy.size.width
            let edgePadding: CGFloat = 4
            let dpadDiameter = 160 * CGFloat(controllerScale)
            let dpadHalf = dpadDiameter / 2
            let minDpadX = dpadHalf + edgePadding
            let maxDpadX = max(minDpadX, proxy.size.width - dpadHalf - edgePadding)
            let minDpadY = max(proxy.safeAreaInsets.top + 64, dpadHalf + edgePadding)
            let maxDpadY = max(minDpadY, proxy.size.height - dpadHalf - edgePadding)
            let dpadX = min(
                max(minDpadX, profile.dpadX(isPortrait: isPortrait) + dpadHalf),
                maxDpadX
            )
            let dpadY = min(
                max(minDpadY, proxy.size.height - profile.dpadY(isPortrait: isPortrait) - dpadHalf),
                maxDpadY
            )

            ZStack {
                // 顶部：悬浮动态岛控制条 (Dynamic Glass Island)
                VStack {
                    HStack(spacing: 12) {
                        // 退出按钮
                        Button(action: onExitGame) {
                            Image(systemName: "chevron.backward")
                                .font(.system(size: 15, weight: .bold))
                                .foregroundStyle(.white)
                                .frame(width: 38, height: 38)
                                .background(.ultraThinMaterial)
                                .clipShape(Circle())
                        }
                        
                        Button { releaseKeys(); confirmClose = true } label: {
                            Image(systemName: "power")
                                .font(.system(size: 15, weight: .bold))
                                .foregroundStyle(.white)
                                .frame(width: 38, height: 38)
                                .background(.ultraThinMaterial)
                                .clipShape(Circle())
                        }
                        .accessibilityLabel("关闭游戏")

                        Spacer(minLength: 8)
                        
                        // 灵动胶囊工具栏：宽度充足时完整并列，宽度受限/横屏一行展示不下时支持丝滑横向滑动
                        if !toolbarCollapsed {
                        ViewThatFits(in: .horizontal) {
                            toolbarButtons
                                .padding(6)
                                .liquidGlass(cornerRadius: 30, strokeOpacity: 0.2)
                            
                            ScrollView(.horizontal, showsIndicators: false) {
                                toolbarButtons
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 6)
                            }
                            .scrollBounceBehavior(.basedOnSize)
                            .frame(height: 48)
                            .liquidGlass(cornerRadius: 30, strokeOpacity: 0.2)
                            .clipShape(RoundedRectangle(cornerRadius: 30, style: .continuous))
                        }
                        }
                        Button { withAnimation { toolbarCollapsed.toggle() } } label: {
                            Image(systemName: toolbarCollapsed ? "chevron.down" : "chevron.up")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(.white.opacity(0.85))
                                .frame(width: 36, height: 36)
                                .background(.ultraThinMaterial)
                                .clipShape(Circle())
                        }
                        .accessibilityLabel(toolbarCollapsed ? "展开工具栏" : "折叠工具栏")
                    }
                    .padding(.leading, max(16, proxy.safeAreaInsets.leading + 8))
                    .padding(.trailing, max(16, proxy.safeAreaInsets.trailing + 8))
                    .padding(.top, max(10, proxy.safeAreaInsets.top + 6))
                    
                    if isLayoutEditMode {
                        // 编辑模式提示栏
                        HStack(spacing: 8) {
                            Image(systemName: "hand.draw.fill")
                                .foregroundStyle(.yellow)
                            Text("自由摆放（\(isPortrait ? "竖屏" : "横屏")独立保存）：拖拽按键调整位置")
                                .font(.system(size: 12, weight: .semibold, design: .rounded))
                                .foregroundStyle(.white)
                            
                            Spacer()
                            
                            Button("完成保存") {
                                withAnimation {
                                    isLayoutEditMode = false
                                }
                                KeyMappingManager.shared.saveProfile(profile, for: gameTitle)
                                HapticManager.shared.actionBurst()
                            }
                            .font(.system(size: 12, weight: .bold))
                            .foregroundStyle(.black)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 5)
                            .background(Color.yellow)
                            .clipShape(Capsule())
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(.ultraThinMaterial)
                        .clipShape(Capsule())
                        .overlay { Capsule().stroke(Color.yellow.opacity(0.4), lineWidth: 1) }
                        .padding(.top, 6)
                    }
                    
                    Spacer()
                }
                
                GlassDpadView(
                    enable8Way: enable8WayDpad,
                    scale: CGFloat(controllerScale),
                    minimalStyle: minimalStyle,
                    onInteraction: bumpActivity
                ) { direction, isDown in
                    guard !isLayoutEditMode, let dir = direction else { return }
                    sendKeyEvent(key: dir.rawValue, code: dir.rawValue, isDown: isDown)
                }
                .allowsHitTesting(!isLayoutEditMode)
                .overlay {
                    if isLayoutEditMode {
                        Circle().strokeBorder(Color.yellow, style: StrokeStyle(lineWidth: 2, dash: [4, 4]))
                            .contentShape(Circle())
                            .gesture(DragGesture().onChanged { value in
                                if dpadDragStart == nil {
                                    dpadDragStart = CGPoint(x: dpadX, y: dpadY)
                                }
                                guard let start = dpadDragStart else { return }
                                let clampedX = min(max(minDpadX, start.x + value.translation.width), maxDpadX)
                                let clampedY = min(max(minDpadY, start.y + value.translation.height), maxDpadY)
                                profile.setDpad(
                                    x: clampedX - dpadHalf,
                                    y: proxy.size.height - clampedY - dpadHalf,
                                    isPortrait: isPortrait
                                )
                            }.onEnded { _ in
                                dpadDragStart = nil
                                KeyMappingManager.shared.saveProfile(profile, for: gameTitle)
                            })
                    }
                }
                .frame(width: dpadDiameter, height: dpadDiameter)
                .position(x: dpadX, y: dpadY)
                .opacity(effectiveOpacity)
                .animation(.easeInOut(duration: 0.35), value: isAutoDimmed)
                .allowsHitTesting(!isControllerHidden)

                // 右下角：动态自定义动作按键群 (横竖屏独立坐标 + 安全区避让)
                ForEach($profile.actionButtons) { $btn in
                    renderDraggableButton(btn: $btn, screenSize: proxy.size, safeInsets: proxy.safeAreaInsets, isPortrait: isPortrait)
                }
                .opacity(effectiveOpacity)
                .animation(.easeInOut(duration: 0.35), value: isAutoDimmed)
                .allowsHitTesting(!isControllerHidden)
            }
        }
        .alert("关闭游戏？", isPresented: $confirmClose) {
            Button("取消", role: .cancel) {}
            Button("关闭游戏", role: .destructive, action: onCloseGame)
        } message: {
            Text("关闭后将结束当前游戏，未保存的进度会丢失。返回游戏库则可以稍后继续。")
        }
        .onAppear {
            self.profile = KeyMappingManager.shared.loadProfile(for: gameTitle)
            bumpActivity()
        }
        .onDisappear {
            idleDimWorkItem?.cancel()
            releaseKeys()
        }
        .onChange(of: scenePhase) { phase in if phase != .active { releaseKeys() } }
        .onChange(of: isControllerHidden) { _ in releaseKeys() }
        .onChange(of: isLayoutEditMode) { editing in
            releaseKeys()
            if editing {
                idleDimWorkItem?.cancel()
                isAutoDimmed = false
            } else {
                bumpActivity()
            }
        }
        .sheet(isPresented: $showKeymapSheet) {
            KeyMappingEditorSheet(
                gameTitle: gameTitle,
                currentProfile: $profile,
                isLayoutEditModeActive: $isLayoutEditMode
            ) {
                // 刷新配置
                self.profile = KeyMappingManager.shared.loadProfile(for: gameTitle)
            }
        }
        .ignoresSafeArea()
    }
    
    // MARK: - 渲染动态可拖拽按键
    @ViewBuilder
    private func renderDraggableButton(btn: Binding<CustomActionButton>, screenSize: CGSize, safeInsets: EdgeInsets, isPortrait: Bool) -> some View {
        let scale = CGFloat(controllerScale)
        let radius: CGFloat = 29 * scale
        let edgePadding: CGFloat = 4
        let minX: CGFloat = radius + edgePadding
        let maxX: CGFloat = max(minX, screenSize.width - radius - edgePadding)
        let minY: CGFloat = max(safeInsets.top + 56, radius + edgePadding)
        let maxY: CGFloat = max(minY, screenSize.height - radius - edgePadding)
        let relX = btn.wrappedValue.xOffset(isPortrait: isPortrait)
        let relY = btn.wrappedValue.yOffset(isPortrait: isPortrait)
        let posX = min(max(minX, screenSize.width + relX), maxX)
        let posY = min(max(minY, screenSize.height + relY), maxY)
        
        ZStack {
            GlassActionButton(
                label: btn.wrappedValue.label,
                subLabel: btn.wrappedValue.subLabel,
                primaryColor: btn.wrappedValue.color,
                triggerMode: btn.wrappedValue.triggerMode,
                scale: scale,
                minimalStyle: minimalStyle,
                resetSignal: keyResetSignal,
                onInteraction: bumpActivity
            ) { isDown in
                if !isLayoutEditMode {
                    sendKeyEvent(key: btn.wrappedValue.key, code: btn.wrappedValue.code, isDown: isDown)
                }
            }
            
            if isLayoutEditMode {
                // 编辑模式高光外圈提示
                Circle()
                    .strokeBorder(style: StrokeStyle(lineWidth: 1.5, dash: [4, 4]))
                    .foregroundStyle(Color.yellow.opacity(0.8))
                    .frame(width: 70 * scale, height: 70 * scale)
            }
        }
        .position(x: posX, y: posY)
        .gesture(
            isLayoutEditMode ?
            DragGesture()
                .onChanged { value in
                    let id = btn.wrappedValue.id
                    if actionDragStart[id] == nil { actionDragStart[id] = CGPoint(x: posX, y: posY) }
                    guard let start = actionDragStart[id] else { return }
                    let clampedX = min(max(minX, start.x + value.translation.width), maxX)
                    let clampedY = min(max(minY, start.y + value.translation.height), maxY)
                    btn.wrappedValue.setOffset(
                        x: clampedX - screenSize.width,
                        y: clampedY - screenSize.height,
                        isPortrait: isPortrait
                    )
                }
                .onEnded { _ in
                    actionDragStart[btn.wrappedValue.id] = nil
                    HapticManager.shared.buttonRelease()
                    KeyMappingManager.shared.saveProfile(profile, for: gameTitle)
                }
            : nil
        )
    }

    private func bumpActivity() {
        idleDimWorkItem?.cancel()
        if isAutoDimmed {
            isAutoDimmed = false
        }
        guard autoDimEnabled && !isLayoutEditMode else { return }
        let work = DispatchWorkItem {
            isAutoDimmed = true
        }
        idleDimWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 4.0, execute: work)
    }
    
    // MARK: - 发送键盘事件到 WebKit
    private func sendKeyEvent(key: String, code: String, isDown: Bool) {
        guard let webView = webView else { return }
        webView.callAsyncJavaScript(
            "if (!window.__emuKeyEvent) throw new Error('输入桥尚未就绪'); window.__emuKeyEvent(key, code, isDown); return true;",
            arguments: ["key": key, "code": code, "isDown": isDown],
            in: nil, in: .page
        ) { result in
            if case .failure(let error) = result {
                GameLogManager.shared.log("虚拟按键发送失败: \(code): \(error.localizedDescription)", level: .error)
            }
        }
    }

    private func releaseKeys() {
        keyResetSignal &+= 1
        webView?.evaluateJavaScript("window.__emuReleaseKeys?.()", completionHandler: nil)
    }
    // MARK: - 顶部工具栏胶囊内容
    @ViewBuilder
    private var toolbarButtons: some View {
        HStack(spacing: 8) {
            Button {
                releaseKeys()
                GameLogManager.shared.openConsole()
            } label: {
                Label("日志", systemImage: "terminal")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(Color.cyan)
                    .padding(8)
                    .background(.ultraThinMaterial)
                    .clipShape(Capsule())
            }
            .accessibilityLabel("查看和复制游戏日志")

            Button { keepScreenAwake.toggle() } label: {
                Label(keepScreenAwake ? "常亮开" : "常亮关", systemImage: keepScreenAwake ? "sun.max.fill" : "sun.max")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(keepScreenAwake ? Color.yellow : Color.white)
                    .padding(8)
                    .background(.ultraThinMaterial)
                    .clipShape(Capsule())
            }
            // 虚拟按键显隐切换
            Button(action: {
                HapticManager.shared.buttonPress()
                withAnimation(.spring(response: 0.35, dampingFraction: 0.8)) {
                    isControllerHidden.toggle()
                }
            }) {
                HStack(spacing: 4) {
                    Image(systemName: isControllerHidden ? "eye.slash.fill" : "eye.fill")
                        .font(.system(size: 13, weight: .bold))
                    Text(isControllerHidden ? "显示按键" : "隐藏按键")
                        .font(.system(size: 12, weight: .bold, design: .rounded))
                }
                .foregroundStyle(isControllerHidden ? Color.yellow : Color.white.opacity(0.85))
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(.ultraThinMaterial)
                .clipShape(Capsule())
            }
            
            // 自定义按键与映射配置入口
            Button(action: {
                HapticManager.shared.buttonPress()
                releaseKeys()
                showKeymapSheet = true
            }) {
                HStack(spacing: 5) {
                    Image(systemName: "gamecontroller.fill")
                        .font(.system(size: 13, weight: .bold))
                    Text("按键定制")
                        .font(.system(size: 12, weight: .bold, design: .rounded))
                }
                .foregroundStyle(Color.cyan)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(.ultraThinMaterial)
                .clipShape(Capsule())
            }
            
            // 2X 快进按键
            Button(action: toggleFastForward) {
                HStack(spacing: 4) {
                    Image(systemName: isFastForwardActive ? "forward.fill" : "forward")
                    Text(isFastForwardActive ? "2.0x" : "1.0x")
                        .font(.system(size: 12, weight: .bold, design: .monospaced))
                }
                .foregroundStyle(isFastForwardActive ? Color.orange : Color.white.opacity(0.8))
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(.ultraThinMaterial)
                .clipShape(Capsule())
            }
            
            Button {
                if gameOrientation == "auto" {
                    let orientation = webView?.window?.windowScene?.interfaceOrientation
                    switch orientation {
                    case .landscapeLeft: gameOrientation = "landscapeLeft"
                    case .landscapeRight: gameOrientation = "landscapeRight"
                    case .portraitUpsideDown: gameOrientation = "portraitUpsideDown"
                    default: gameOrientation = "portrait"
                    }
                } else { gameOrientation = "auto" }
            } label: {
                Image(systemName: "lock.rotation")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 36, height: 36)
                    .background(gameOrientation == "auto" ? Color.clear : Color.cyan.opacity(0.55))
                    .background(.ultraThinMaterial)
                    .clipShape(Circle())
            }
            .accessibilityLabel(gameOrientation == "auto" ? "锁定当前方向" : "解除方向锁定")
            .accessibilityValue(gameOrientation == "auto" ? "未锁定" : "已锁定")

            Button { showPerformanceMonitor.toggle() } label: {
                Image(systemName: "speedometer")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(showPerformanceMonitor ? Color.cyan : Color.white.opacity(0.85))
                    .frame(width: 36, height: 36)
                    .background(.ultraThinMaterial)
                    .clipShape(Circle())
            }
            .accessibilityLabel("性能监控")

            // 透明度调节
            Menu {
                Button("清晰 (100%)") { controllerOpacity = 1.0 }
                Button("沉浸 (70%)") { controllerOpacity = 0.70 }
                Button("幽灵 (40%)") { controllerOpacity = 0.40 }
            } label: {
                Image(systemName: "slider.horizontal.below.square.and.square.filled")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.85))
                    .frame(width: 36, height: 36)
                    .background(.ultraThinMaterial)
                    .clipShape(Circle())
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }
    
    // MARK: - 游戏倍速快进
    private func toggleFastForward() {
        isFastForwardActive.toggle()
        HapticManager.shared.actionBurst()
        let speed = isFastForwardActive ? 2.0 : 1.0
        
        let js = """
        (function() {
            const media = document.querySelectorAll('audio, video');
            media.forEach(m => m.playbackRate = \(speed));
        })();
        """
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }
}
