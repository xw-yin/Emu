import SwiftUI

enum DpadDirection: String, CaseIterable, Hashable {
    case up = "ArrowUp"
    case down = "ArrowDown"
    case left = "ArrowLeft"
    case right = "ArrowRight"
}

/// 次世代流体悬浮十字方向键 (支持 ±8° 防抖滞回、4向/8向切换、缩放与极简低开销模式)
struct GlassDpadView: View {
    var enable8Way: Bool = false
    var scale: CGFloat = 1.0
    var minimalStyle: Bool = false
    var onInteraction: (() -> Void)? = nil
    let onDirectionChanged: (DpadDirection?, Bool) -> Void
    
    @GestureState private var gestureActive = false
    @State private var activeDirections: Set<DpadDirection> = []
    
    private var dpadSize: CGFloat { 160 * scale }
    
    var body: some View {
        ZStack {
            // 底部基座圆盘（极简模式省去实时毛玻璃模糊开销）
            Group {
                if minimalStyle {
                    Circle()
                        .fill(Color.black.opacity(0.32))
                } else {
                    Circle()
                        .fill(.ultraThinMaterial)
                }
            }
            .frame(width: dpadSize, height: dpadSize)
            .overlay {
                Circle()
                    .stroke(
                        LinearGradient(
                            colors: [Color.white.opacity(0.38), Color.white.opacity(0.06), Color.cyan.opacity(0.22)],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        ),
                        lineWidth: 1.5
                    )
            }
            .shadow(color: minimalStyle ? .clear : Color.black.opacity(0.28), radius: 10, x: 0, y: 4)
            
            // 四个方向的高光指示扇区（以轻量径向渐变替代实时 blur）
            directionIndicator(direction: .up, icon: "chevron.up", offset: CGSize(width: 0, height: -46 * scale))
            directionIndicator(direction: .down, icon: "chevron.down", offset: CGSize(width: 0, height: 46 * scale))
            directionIndicator(direction: .left, icon: "chevron.left", offset: CGSize(width: -46 * scale, height: 0))
            directionIndicator(direction: .right, icon: "chevron.right", offset: CGSize(width: 46 * scale, height: 0))
            
            // 中心触觉凹点 (Center Pivot)
            Circle()
                .fill(
                    RadialGradient(
                        colors: [Color.white.opacity(0.18), Color.white.opacity(0.02)],
                        center: .center,
                        startRadius: 0,
                        endRadius: 20 * scale
                    )
                )
                .frame(width: 38 * scale, height: 38 * scale)
                .overlay {
                    Circle().stroke(Color.white.opacity(0.2), lineWidth: 1)
                }
        }
        .contentShape(Circle())
        .gesture(
            DragGesture(minimumDistance: 0)
                .updating($gestureActive) { _, active, _ in active = true }
                .onChanged { value in
                    onInteraction?()
                    handleTouch(location: value.location)
                }
                .onEnded { _ in
                    releaseTouch()
                }
        )
        .onChange(of: gestureActive) { active in if !active { releaseTouch() } }
        .onDisappear { releaseTouch() }
    }
    
    @ViewBuilder
    private func directionIndicator(direction: DpadDirection, icon: String, offset: CGSize) -> some View {
        let isActive = activeDirections.contains(direction)
        
        Image(systemName: icon)
            .font(.system(size: 20 * scale, weight: .bold))
            .foregroundStyle(isActive ? Color.cyan : Color.white.opacity(0.72))
            .frame(width: 44 * scale, height: 44 * scale)
            .background {
                if isActive {
                    Circle()
                        .fill(
                            RadialGradient(
                                colors: [Color.cyan.opacity(0.38), Color.cyan.opacity(0.0)],
                                center: .center,
                                startRadius: 2,
                                endRadius: 24 * scale
                            )
                        )
                }
            }
            .scaleEffect(isActive ? 1.2 : 1.0)
            .offset(offset)
            .animation(.interactiveSpring(response: 0.16, dampingFraction: 0.65), value: isActive)
    }
    
    private func handleTouch(location: CGPoint) {
        let center = CGPoint(x: dpadSize / 2, y: dpadSize / 2)
        let dx = location.x - center.x
        let dy = location.y - center.y
        let distance = sqrt(dx * dx + dy * dy)
        
        // 死区判定：太靠近中心不触发
        guard distance > 14 * scale else {
            if !activeDirections.isEmpty {
                releaseTouch()
            }
            return
        }
        
        let angle = atan2(dy, dx) * 180 / .pi // -180 ... 180
        let newDirections: Set<DpadDirection>
        
        if enable8Way {
            newDirections = resolve8Way(angle: angle)
        } else {
            newDirections = [resolve4WayWithHysteresis(angle: angle, current: activeDirections.first)]
        }
        
        if activeDirections != newDirections {
            let toRelease = activeDirections.subtracting(newDirections)
            let toPress = newDirections.subtracting(activeDirections)
            for dir in toRelease {
                onDirectionChanged(dir, false)
            }
            activeDirections = newDirections
            if !toPress.isEmpty {
                HapticManager.shared.directionChange()
                for dir in toPress {
                    onDirectionChanged(dir, true)
                }
            }
        }
    }
    
    /// 4 向判定（带 ±8° 滞回区间，彻底消除 45° 对角边界抖动）
    private func resolve4WayWithHysteresis(angle: CGFloat, current: DpadDirection?) -> DpadDirection {
        let h: CGFloat = 8.0
        if let current {
            switch current {
            case .up:
                if angle >= -135 - h && angle <= -45 + h { return .up }
            case .down:
                if angle >= 45 - h && angle <= 135 + h { return .down }
            case .right:
                if angle >= -45 - h && angle <= 45 + h { return .right }
            case .left:
                if angle >= 135 - h || angle <= -135 + h { return .left }
            }
        }
        if angle >= -135 && angle <= -45 { return .up }
        if angle >= 45 && angle <= 135 { return .down }
        if abs(angle) > 135 { return .left }
        return .right
    }
    
    /// 8 向判定（支持斜向移动插件）
    private func resolve8Way(angle: CGFloat) -> Set<DpadDirection> {
        if angle >= -22.5 && angle < 22.5 { return [.right] }
        if angle >= 22.5 && angle < 67.5 { return [.right, .down] }
        if angle >= 67.5 && angle < 112.5 { return [.down] }
        if angle >= 112.5 && angle < 157.5 { return [.down, .left] }
        if angle >= 157.5 || angle < -157.5 { return [.left] }
        if angle >= -157.5 && angle < -112.5 { return [.left, .up] }
        if angle >= -112.5 && angle < -67.5 { return [.up] }
        return [.up, .right]
    }
    
    private func releaseTouch() {
        if !activeDirections.isEmpty {
            for dir in activeDirections {
                onDirectionChanged(dir, false)
            }
            HapticManager.shared.buttonRelease()
        }
        activeDirections.removeAll()
    }
}
