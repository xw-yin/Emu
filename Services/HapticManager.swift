import UIKit

/// 次世代震动反馈管理器：模拟真实微动开关的段落感与冲击感
final class HapticManager {
    static let shared = HapticManager()
    
    private let lightImpact = UIImpactFeedbackGenerator(style: .rigid)
    private let mediumImpact = UIImpactFeedbackGenerator(style: .medium)
    private let heavyImpact = UIImpactFeedbackGenerator(style: .heavy)
    private let selectionFeedback = UISelectionFeedbackGenerator()
    
    private init() {
        prepare()
    }
    
    func prepare() {
        lightImpact.prepare()
        mediumImpact.prepare()
        heavyImpact.prepare()
        selectionFeedback.prepare()
    }
    
    private var isEnabled: Bool {
        if UserDefaults.standard.object(forKey: "controllerHapticsEnabled") == nil { return true }
        return UserDefaults.standard.bool(forKey: "controllerHapticsEnabled")
    }
    
    /// 按键按下：清脆微动段落反馈
    func buttonPress() {
        guard isEnabled else { return }
        lightImpact.impactOccurred(intensity: 0.85)
        lightImpact.prepare()
    }
    
    /// 按键抬起：轻微释放反馈
    func buttonRelease() {
        guard isEnabled else { return }
        lightImpact.impactOccurred(intensity: 0.4)
        lightImpact.prepare()
    }
    
    /// 方向键滑动变向
    func directionChange() {
        guard isEnabled else { return }
        selectionFeedback.selectionChanged()
        selectionFeedback.prepare()
    }
    
    /// 重按键（如冲刺/爆发）
    func actionBurst() {
        guard isEnabled else { return }
        heavyImpact.impactOccurred(intensity: 1.0)
        heavyImpact.prepare()
    }
}
