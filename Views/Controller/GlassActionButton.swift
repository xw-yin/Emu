import SwiftUI

/// 次世代流体玻璃动作按键 (支持普通 / 锁定常按 / 自动连发、缩放与低开销径向光晕)
struct GlassActionButton: View {
    let label: String
    let subLabel: String?
    let primaryColor: Color
    var triggerMode: ButtonTriggerMode = .momentary
    var scale: CGFloat = 1.0
    var minimalStyle: Bool = false
    var resetSignal: Int = 0
    var onInteraction: (() -> Void)? = nil
    let onStateChange: (Bool) -> Void
    
    @GestureState private var gestureActive = false
    @State private var isPressed: Bool = false
    @State private var isToggleLocked: Bool = false
    @State private var turboTimer: Timer? = nil
    @State private var turboKeyDown: Bool = false
    
    private var isVisuallyActive: Bool {
        isPressed || isToggleLocked
    }
    
    private var diameter: CGFloat { 58 * scale }
    
    var body: some View {
        ZStack {
            // 轻量径向渐变光晕（替代动态 blur，显著降低 GPU 合成开销）
            Circle()
                .fill(
                    RadialGradient(
                        colors: [
                            primaryColor.opacity(isVisuallyActive ? 0.50 : 0.10),
                            primaryColor.opacity(0.0)
                        ],
                        center: .center,
                        startRadius: diameter * 0.25,
                        endRadius: diameter * 0.72
                    )
                )
                .frame(width: diameter * 1.4, height: diameter * 1.4)
            
            // 按键本体
            Group {
                if minimalStyle {
                    Circle().fill(Color.black.opacity(isVisuallyActive ? 0.48 : 0.30))
                } else {
                    Circle().fill(.ultraThinMaterial)
                }
            }
            .frame(width: diameter, height: diameter)
            .overlay {
                Circle()
                    .stroke(
                        LinearGradient(
                            colors: [
                                Color.white.opacity(isVisuallyActive ? 0.92 : 0.4),
                                primaryColor.opacity(isVisuallyActive ? 0.85 : 0.22),
                                Color.clear
                            ],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        ),
                        lineWidth: isVisuallyActive ? 2.0 : 1.2
                    )
            }
            .overlay {
                VStack(spacing: 1) {
                    Text(label)
                        .font(.system(size: 19 * scale, weight: .bold, design: .rounded))
                        .foregroundStyle(isVisuallyActive ? primaryColor : Color.white.opacity(0.92))
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                    
                    if let sub = subLabel, !sub.isEmpty {
                        Text(sub)
                            .font(.system(size: 9 * scale, weight: .medium, design: .rounded))
                            .foregroundStyle(Color.white.opacity(0.55))
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 4)
            }
            .overlay(alignment: .topTrailing) {
                if triggerMode == .toggle {
                    Image(systemName: isToggleLocked ? "lock.fill" : "lock.open")
                        .font(.system(size: 9 * scale, weight: .bold))
                        .foregroundStyle(isToggleLocked ? Color.yellow : Color.white.opacity(0.5))
                        .padding(4)
                } else if triggerMode == .turbo {
                    Image(systemName: "bolt.fill")
                        .font(.system(size: 9 * scale, weight: .bold))
                        .foregroundStyle(isPressed ? Color.yellow : Color.orange.opacity(0.75))
                        .padding(4)
                }
            }
            .shadow(color: minimalStyle ? .clear : Color.black.opacity(0.28), radius: 6, x: 0, y: 3)
            .scaleEffect(isPressed ? 0.90 : 1.0)
        }
        .contentShape(Circle())
        .simultaneousGesture(
            DragGesture(minimumDistance: 0)
                .updating($gestureActive) { _, active, _ in active = true }
                .onChanged { _ in
                    onInteraction?()
                    if !isPressed {
                        handlePressDown()
                    }
                }
                .onEnded { _ in
                    handlePressUp()
                }
        )
        .onChange(of: gestureActive) { active in
            if !active && isPressed { handlePressUp() }
        }
        .onChange(of: resetSignal) { _ in
            forceReset()
        }
        .onChange(of: triggerMode) { _ in
            forceReset()
        }
        .onDisappear {
            forceReset()
        }
        .animation(.interactiveSpring(response: 0.2, dampingFraction: 0.62), value: isVisuallyActive)
    }
    
    private func handlePressDown() {
        isPressed = true
        HapticManager.shared.buttonPress()
        switch triggerMode {
        case .momentary:
            onStateChange(true)
        case .toggle:
            isToggleLocked.toggle()
            onStateChange(isToggleLocked)
        case .turbo:
            startTurbo()
        }
    }
    
    private func handlePressUp() {
        guard isPressed else { return }
        isPressed = false
        switch triggerMode {
        case .momentary:
            HapticManager.shared.buttonRelease()
            onStateChange(false)
        case .toggle:
            break
        case .turbo:
            stopTurbo()
            HapticManager.shared.buttonRelease()
        }
    }
    
    private func startTurbo() {
        stopTurbo()
        turboKeyDown = true
        onStateChange(true)
        // 每 95ms 交替按下/抬起，兼顾 RPG Maker 60fps 帧采样
        turboTimer = Timer.scheduledTimer(withTimeInterval: 0.095, repeats: true) { _ in
            turboKeyDown.toggle()
            onStateChange(turboKeyDown)
        }
    }
    
    private func stopTurbo() {
        turboTimer?.invalidate()
        turboTimer = nil
        if turboKeyDown {
            turboKeyDown = false
            onStateChange(false)
        }
    }
    
    private func forceReset() {
        stopTurbo()
        if isPressed {
            isPressed = false
            if triggerMode == .momentary {
                onStateChange(false)
            }
        }
        if isToggleLocked {
            isToggleLocked = false
            onStateChange(false)
        }
    }
}
