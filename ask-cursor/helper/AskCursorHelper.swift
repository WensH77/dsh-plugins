import Cocoa

// ask-cursor 的本机 helper：在鼠标周围画蓝色脉冲环。
// 它不替换系统指针，不监听键鼠事件；只读取 NSEvent.mouseLocation 并维护一个
// 透明、鼠标可穿透、不抢焦点的置顶面板。stdin 被关闭时自动退出。

private let ringSize: CGFloat = 128
private let cycle: CFTimeInterval = 1.6

private final class RingView: NSView {
    private let startedAt = CACurrentMediaTime()

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        context.clear(bounds)
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        let elapsed = CACurrentMediaTime() - startedAt
        let blue = CGColor(srgbRed: 0.18, green: 0.53, blue: 1.0, alpha: 1.0)

        // 系统开启「减弱动态效果」时不扩散，画固定的双环。
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            for (index, radius) in [22.0, 34.0].enumerated() {
                context.saveGState()
                context.setStrokeColor(blue.copy(alpha: index == 0 ? 0.95 : 0.45) ?? blue)
                context.setLineWidth(index == 0 ? 3.0 : 2.0)
                context.addEllipse(in: CGRect(
                    x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
                context.strokePath()
                context.restoreGState()
            }
            return
        }

        // 三圈错开的扩散环：每圈从靠内的小半径向外扩散并渐隐。
        for index in 0..<3 {
            let phase = (elapsed / cycle + Double(index) / 3.0).truncatingRemainder(dividingBy: 1.0)
            let radius = 14.0 + 34.0 * phase
            let fade = 1.0 - phase
            let alpha = fade * 0.95
            context.saveGState()
            context.setShadow(offset: .zero, blur: 6.0, color: blue.copy(alpha: alpha * 0.55) ?? blue)
            context.setStrokeColor(blue.copy(alpha: alpha * 0.95) ?? blue)
            context.setLineWidth(2.8 - 1.2 * phase)
            context.addEllipse(in: CGRect(
                x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
            context.strokePath()
            context.restoreGState()
        }
    }
}

private func makePanel() -> NSPanel {
    let panel = NSPanel(
        contentRect: NSRect(x: 0, y: 0, width: ringSize, height: ringSize),
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false
    )
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.ignoresMouseEvents = true
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.level = .screenSaver
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.contentView = RingView(frame: NSRect(x: 0, y: 0, width: ringSize, height: ringSize))
    return panel
}

if CommandLine.arguments.contains("--probe") {
    // 自动化测试用：不开窗口，只验证可启动以及 stdin 关闭后会退出。
    FileHandle.standardOutput.write("READY\n".data(using: .utf8)!)
    while readLine() != nil {}
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let panel = makePanel()
let mouse = NSEvent.mouseLocation
// 鼠标位置是箭头热点（左上角）。把环心稍稍放在热点右下方，让光环围住整个箭头。
panel.setFrameOrigin(NSPoint(x: mouse.x + 7 - ringSize / 2, y: mouse.y - 10 - ringSize / 2))
panel.orderFrontRegardless()

let timer = Timer(timeInterval: 1.0 / 60.0, repeats: true) { _ in
    let pointer = NSEvent.mouseLocation
    panel.setFrameOrigin(NSPoint(x: pointer.x + 7 - ringSize / 2, y: pointer.y - 10 - ringSize / 2))
    if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
        panel.contentView?.needsDisplay = true
    }
}
RunLoop.main.add(timer, forMode: .common)

// 父进程（DSH 宿主插件）持有 stdin 管道的写端。管道关闭意味着父进程退出或被卸载，
// 这里必须自行收尾，避免把置顶窗口留在屏幕上。
DispatchQueue.global(qos: .utility).async {
    while readLine() != nil {}
    DispatchQueue.main.async {
        timer.invalidate()
        panel.orderOut(nil)
        NSApp.terminate(nil)
    }
}

app.run()
