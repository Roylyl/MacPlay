import AppKit
import SwiftUI

struct SimulationSettings: Codable, Equatable {
    var enabled = true
    var reverseVertical = false
    var reverseHorizontal = false
    var backEnabled = true

    var receiverMessage: [String: Any] {
        [
            "type": "simulation-settings", "enabled": enabled,
            "reverseVertical": reverseVertical, "reverseHorizontal": reverseHorizontal,
            "backEnabled": backEnabled
        ]
    }
}

@MainActor
final class SimulationControls: ObservableObject {
    @Published private(set) var ready = false
    @Published private(set) var angle = 0.0
    @Published private(set) var turning = false
    @Published private(set) var pressed = false
    @Published private(set) var siriPending = false
    @Published private(set) var speechActive = false
    @Published private(set) var feedback = ""

    private struct Press {
        let id: String
        let token: String
        var observed = false
    }

    var send: ([String: Any]) -> Bool = { _ in false }
    private var epoch: Int?
    private var press: Press?
    private var siriToken: String?
    @Published private var siriCooldown = false
    private var glowTimer: Task<Void, Never>?
    private var siriTimer: Task<Void, Never>?
    private var dragAngle: Double?
    private var dragRemainder = 0.0
    private var dragging = false
    private var recentToken: String?
    private var recentDeadline: TimeInterval = 0
    private var feedbackTimer: Task<Void, Never>?
    var canTriggerSiri: Bool { ready && !siriPending && !siriCooldown }

    func receive(_ message: [String: Any]) {
        guard let type = message["type"] as? String, let incoming = message["workerEpoch"] as? Int else { return }
        if type == "peripheral-state" {
            if let epoch, incoming < epoch { return }
            let nextReady = message["ready"] as? Bool == true
            if incoming != epoch || !nextReady { resetGesture(sendRelease: false) }
            epoch = incoming
            if ready != nextReady { ready = nextReady }
            let speaking = nextReady && message["speechActive"] as? Bool == true
            if speechActive != speaking { speechActive = speaking }
            let owner = message["selectOwner"] as? [String: String]
            if var current = press {
                if owner?["source"] == "main", owner?["pressId"] == current.id {
                    current.observed = true
                    press = current
                } else if current.observed {
                    clearPress()
                }
            }
            let selected = press != nil || owner != nil
            if pressed != selected { pressed = selected }
            return
        }
        guard ready, incoming == epoch else { return }
        if type == "knob-wheel-motion", let steps = message["steps"] as? Int, steps != 0, (-384...384).contains(steps) {
            showRotation(Double(steps) * 15)
        }
        if type == "peripheral-result", message["source"] as? String == "main",
           let token = message["token"] as? String {
            let status = message["status"] as? String
            if token == siriToken { siriToken = nil; siriPending = false }
            if token == press?.token, status != "written" { clearPress() }
            if token == recentToken, ProcessInfo.processInfo.systemUptime < recentDeadline, status != "written" {
                let reason = message["reason"] as? String
                if reason == "busy" || reason == "expired" { showFeedback("控制通道繁忙") }
                else if status == "unknown" { showFeedback("操作结果未确认") }
                else if reason == "write-failed" { showFeedback("操作未发送") }
            }
        }
    }

    func disconnected() {
        resetGesture(sendRelease: false)
        ready = false
        pressed = false
        speechActive = false
        epoch = nil
    }

    func releaseWindowInput() { resetGesture(sendRelease: true) }

    func triggerSiri() {
        guard canTriggerSiri, let epoch else { return }
        let token = UUID().uuidString
        guard action(["command": "siri"], epoch: epoch, token: token) else { return }
        siriToken = token
        siriPending = true
        siriCooldown = true
        siriTimer?.cancel()
        siriTimer = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            self?.siriCooldown = false
        }
    }

    func beginPress() -> String? {
        guard ready, press == nil, let epoch else { return nil }
        let id = UUID().uuidString
        let token = UUID().uuidString
        guard action(["command": "knob", "action": "press", "down": true, "pressId": id], epoch: epoch, token: token) else { return nil }
        press = Press(id: id, token: token)
        pressed = true
        return id
    }

    func endPress(_ id: String?) {
        guard let current = press, current.id == id else { return }
        clearPress()
        if let epoch {
            _ = action(["command": "knob", "action": "press", "down": false, "pressId": current.id], epoch: epoch, release: true)
        }
    }

    func step(_ steps: Int) {
        guard ready else { return }
        showRotation(Double(steps) * 15)
        sendRotation(steps)
    }

    func back() {
        guard ready, let epoch else { return }
        endPress(press?.id)
        _ = action(["command": "knob", "action": "back"], epoch: epoch)
    }

    func drag(to point: CGPoint, size: CGSize) {
        guard ready else { return }
        let x = Double(point.x - size.width / 2)
        let y = Double(point.y - size.height / 2)
        let next = hypot(x, y) < 10 ? nil : atan2(y, x) * 180 / .pi
        let previous = dragAngle
        dragAngle = next
        if !dragging { dragging = true; dragRemainder = 0; return }
        guard let previous, let next else { dragRemainder = 0; return }
        let turn = (next - previous + 540).truncatingRemainder(dividingBy: 360) - 180
        guard turn != 0 else { return }
        showRotation(turn)
        if dragRemainder.sign != turn.sign { dragRemainder = 0 }
        dragRemainder += turn
        let steps = Int(dragRemainder / 15)
        dragRemainder -= Double(steps) * 15
        sendRotation(steps)
    }

    func endDrag() {
        dragging = false
        dragAngle = nil
        dragRemainder = 0
    }

    private func action(_ fields: [String: Any], epoch: Int, token: String = UUID().uuidString, release: Bool = false) -> Bool {
        guard release || NSApp.isActive && NSApp.keyWindow?.isVisible == true else { return false }
        var message = fields
        message["type"] = "peripheral-action"
        message["source"] = "main"
        message["workerEpoch"] = epoch
        message["token"] = token
        if !release {
            message["expiresAt"] = Int(Date().timeIntervalSince1970 * 1000) + 350
        }
        guard send(message) else { return false }
        if !release {
            recentToken = token
            recentDeadline = ProcessInfo.processInfo.systemUptime + 1
        }
        return true
    }

    private func sendRotation(_ steps: Int) {
        guard let epoch, steps != 0, (-384...384).contains(steps) else { return }
        endPress(press?.id)
        var remaining = steps
        while remaining != 0 {
            let count = min(12, max(-12, remaining))
            guard action(["command": "knob", "action": "rotate", "steps": count], epoch: epoch) else { return }
            remaining -= count
        }
    }

    private func showRotation(_ degrees: Double) {
        angle = (angle + degrees).truncatingRemainder(dividingBy: 360)
        if !turning { turning = true }
        glowTimer?.cancel()
        glowTimer = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(220))
            guard !Task.isCancelled else { return }
            self?.turning = false
        }
    }

    private func showFeedback(_ value: String) {
        feedback = value
        feedbackTimer?.cancel()
        feedbackTimer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.feedback = ""
        }
    }

    private func clearPress() {
        press = nil
        if pressed { pressed = false }
    }

    private func resetGesture(sendRelease: Bool) {
        if sendRelease, let press, let epoch {
            _ = send(["type": "peripheral-release", "source": "main", "workerEpoch": epoch, "pressId": press.id])
        }
        clearPress()
        endDrag()
        glowTimer?.cancel()
        if turning { turning = false }
        siriTimer?.cancel()
        siriToken = nil
        if siriPending { siriPending = false }
        siriCooldown = false
        recentToken = nil
        feedbackTimer?.cancel()
        if !feedback.isEmpty { feedback = "" }
    }
}

struct MacPlaySimulationView: View {
    @ObservedObject var controls: SimulationControls
    @Binding var settings: SimulationSettings
    @FocusState private var knobFocused: Bool
    @State private var knobKeyPress: String?
    @State private var knobKey: KeyEquivalent?

    private let diameter: CGFloat = 106

    var body: some View {
        Section(L("语音按键")) {
            HStack(spacing: 12) {
                Image(systemName: "mic").font(.title3).foregroundStyle(.secondary)
                Text("Siri")
                if controls.speechActive {
                    Image(systemName: "waveform").foregroundStyle(.tint)
                        .accessibilityLabel(L("Siri正在使用"))
                }
                Spacer()
                Button(L("触发Siri")) { controls.triggerSiri() }
                    .disabled(!controls.canTriggerSiri)
            }
            DisclosureGroup(L("按键映射")) {
                mapping("IDEmu映射", "ControlElementsMFL.CPTTButton1 · 1298 (0x0512)")
                mapping("CarPlay动作", "requestSiri · buttonDown + buttonUp")
            }
        }
        Section(L("旋钮")) {
            HStack(alignment: .top, spacing: 20) {
                knob.padding(.top, 4)
                VStack(alignment: .leading, spacing: 9) {
                    HStack(spacing: 7) {
                        Button(L("逆时针一步")) { controls.step(-1) }.disabled(!controls.ready)
                        Button(L("顺时针一步")) { controls.step(1) }.disabled(!controls.ready)
                        KnobPressButton(controls: controls)
                        Button(L("回退")) { controls.back() }.disabled(!controls.ready)
                    }
                    Toggle(L("鼠标滚轮代替旋钮"), isOn: $settings.enabled)
                    if settings.enabled {
                        Toggle(L("上下方向反转"), isOn: $settings.reverseVertical)
                        Toggle(L("左右方向反转"), isOn: $settings.reverseHorizontal)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 7)
            DisclosureGroup(L("旋钮映射")) {
                mapping("IDEmu映射", "ControlElementsMFL.CRotarySteps · 3120 (0x0C30)")
                mapping("按压映射", "ControlElementsMFL.CRotaryPress · 3121 (0x0C31)")
                mapping("CarPlay动作", "hidSendReport · wheel / select")
            }
        }
        Section(L("返回")) {
            Toggle(L("鼠标右键返回"), isOn: $settings.backEnabled)
            if !controls.feedback.isEmpty {
                Text(L(controls.feedback)).foregroundStyle(.secondary).font(.callout)
            }
        }
        .onDisappear { controls.releaseWindowInput() }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didResignKeyNotification)) { _ in
            controls.releaseWindowInput()
        }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didMiniaturizeNotification)) { _ in
            controls.releaseWindowInput()
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
            controls.releaseWindowInput()
        }
    }

    private var knob: some View {
        ZStack {
            Circle().fill(.quaternary)
            Circle().strokeBorder(controls.turning || controls.pressed ? Color.accentColor : Color.secondary.opacity(0.3), lineWidth: 2)
            Circle().fill(.background).padding(9)
            Capsule().fill(controls.pressed ? Color.accentColor : Color.secondary)
                .frame(width: 4, height: 13).offset(y: -28)
                .rotationEffect(.degrees(controls.angle))
        }
        .frame(width: diameter, height: diameter)
        .contentShape(Circle())
        .focusable()
        .focused($knobFocused)
        .accessibilityLabel(L("旋钮"))
        .accessibilityAdjustableAction { direction in
            if direction == .increment { controls.step(1) }
            if direction == .decrement { controls.step(-1) }
        }
        .accessibilityAction {
            let id = controls.beginPress()
            controls.endPress(id)
        }
        .gesture(DragGesture(minimumDistance: 0)
            .onChanged { value in
                guard controls.ready else { return }
                knobFocused = true
                controls.drag(to: value.location, size: CGSize(width: diameter, height: diameter))
            }.onEnded { value in
                controls.drag(to: value.location, size: CGSize(width: diameter, height: diameter))
                controls.endDrag()
            })
        .onKeyPress(keys: [.rightArrow, .upArrow, .leftArrow, .downArrow], phases: [.down, .repeat]) { event in
            guard controls.ready else { return .ignored }
            controls.step(event.key == .rightArrow || event.key == .upArrow ? 1 : -1)
            return .handled
        }
        .onKeyPress(keys: [.space, .return], phases: [.down, .up, .repeat]) { event in
            if event.phase == .up {
                if knobKey == event.key {
                    controls.endPress(knobKeyPress)
                    knobKeyPress = nil
                    knobKey = nil
                }
                return .handled
            }
            guard controls.ready else { return .ignored }
            if event.phase == .down, knobKeyPress == nil {
                knobKeyPress = controls.beginPress()
                if knobKeyPress != nil { knobKey = event.key }
            }
            return .handled
        }
        .onChange(of: knobFocused) { _, isFocused in
            if !isFocused {
                controls.endPress(knobKeyPress)
                knobKeyPress = nil
                knobKey = nil
                controls.endDrag()
            }
        }
        .onChange(of: controls.ready) { _, ready in
            if !ready { knobKeyPress = nil; knobKey = nil }
        }
        .opacity(controls.ready ? 1 : 0.55)
    }

    private func mapping(_ title: String, _ value: String) -> some View {
        LabeledContent(L(title)) {
            Text(value).font(.caption.monospaced()).textSelection(.enabled)
        }
    }
}

// A normal button fires on release. The rotary switch needs two events,
// including a release after dragging outside the button or losing focus.
private struct KnobPressButton: NSViewRepresentable {
    @ObservedObject var controls: SimulationControls

    func makeNSView(context: Context) -> HeldKnobButton {
        let button = HeldKnobButton(frame: .zero)
        button.bezelStyle = .rounded
        button.setButtonType(.momentaryPushIn)
        button.target = button
        button.action = #selector(HeldKnobButton.accessibilityClick)
        return button
    }

    func updateNSView(_ button: HeldKnobButton, context: Context) {
        button.controls = controls
        button.title = L("旋钮按压")
        button.isEnabled = controls.ready
        if !controls.ready { button.endPress() }
        button.highlight(controls.pressed)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: HeldKnobButton, context: Context) -> CGSize? {
        nsView.fittingSize
    }
}

@MainActor
private final class HeldKnobButton: NSButton {
    weak var controls: SimulationControls?
    private var id: String?
    private var keyCode: UInt16?
    override var acceptsFirstResponder: Bool { isEnabled }

    override func mouseDown(with event: NSEvent) {
        guard isEnabled, event.buttonNumber == 0, id == nil else { return }
        window?.makeFirstResponder(self)
        id = controls?.beginPress()
    }

    override func mouseUp(with event: NSEvent) {
        if keyCode == nil, event.buttonNumber == 0 { endPress() }
    }

    override func keyDown(with event: NSEvent) {
        guard [36, 49, 76].contains(event.keyCode) else { super.keyDown(with: event); return }
        guard isEnabled, !event.isARepeat, id == nil else { return }
        id = controls?.beginPress()
        if id != nil { keyCode = event.keyCode }
    }

    override func keyUp(with event: NSEvent) {
        if keyCode == event.keyCode { endPress() }
        else { super.keyUp(with: event) }
    }

    override func resignFirstResponder() -> Bool {
        endPress()
        return super.resignFirstResponder()
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if newWindow !== window { endPress() }
        super.viewWillMove(toWindow: newWindow)
    }

    @objc func accessibilityClick() {
        let press = controls?.beginPress()
        controls?.endPress(press)
    }

    func endPress() {
        controls?.endPress(id)
        id = nil
        keyCode = nil
    }
}
