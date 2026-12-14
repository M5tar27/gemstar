import UIKit
import Capacitor
import AVFoundation
import StoreKit

// Native iPhone features for Gemstar. The JavaScript names match the Android app, so the
// website code calls Capacitor.Plugins.GemstarAudio / GemstarBilling on both.

class GemstarViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(GemstarAudioPlugin())
        bridge?.registerPluginInstance(GemstarBillingPlugin())
        bridge?.registerPluginInstance(GemstarSharePlugin())
    }
}

// MARK: - Recording

@objc(GemstarAudioPlugin)
public class GemstarAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "GemstarAudioPlugin"
    public let jsName = "GemstarAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        "requestMic", "getInfo", "beginMonitor", "appendMonitor", "clearMonitor",
        "start", "stop", "readTake", "releaseTake", "abort"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    private let lock = NSLock()
    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private var monitor: AVAudioPCMBuffer?
    private var monitorFill = 0
    // Guarded by `lock` (written on the audio tap thread).
    private var take: [Float] = []
    private var capFrames = 0
    private var firstInputHost: UInt64 = 0
    private var monitorHost: UInt64 = 0
    private var takeRate: Double = 48000

    private func configureSession() throws {
        let s = AVAudioSession.sharedInstance()
        try s.setCategory(.playAndRecord, mode: .measurement, options: [.allowBluetoothA2DP, .defaultToSpeaker])
        try s.setPreferredSampleRate(48000)
        try s.setPreferredIOBufferDuration(0.005)
        try s.setActive(true)
    }

    private var usingBluetooth: Bool {
        let route = AVAudioSession.sharedInstance().currentRoute
        let bt: [AVAudioSession.Port] = [.bluetoothA2DP, .bluetoothHFP, .bluetoothLE]
        return (route.outputs + route.inputs).contains { bt.contains($0.portType) }
    }

    @objc func requestMic(_ call: CAPPluginCall) {
        AVAudioSession.sharedInstance().requestRecordPermission { ok in call.resolve(["granted": ok]) }
    }

    @objc func getInfo(_ call: CAPPluginCall) {
        do {
            try configureSession()
            call.resolve(["sampleRate": AVAudioSession.sharedInstance().sampleRate])
        } catch { call.reject("audio session: \(error.localizedDescription)") }
    }

    @objc func beginMonitor(_ call: CAPPluginCall) {
        let frames = call.getInt("frames") ?? 0
        let rate = call.getDouble("sampleRate") ?? 48000
        guard frames > 0, frames <= Int(rate) * 900,
              let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 2),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames))
        else { return call.reject("bad monitor size") }
        buffer.frameLength = AVAudioFrameCount(frames)
        monitor = buffer
        monitorFill = 0
        call.resolve()
    }

    @objc func appendMonitor(_ call: CAPPluginCall) {
        guard let buffer = monitor, let channels = buffer.floatChannelData,
              let b64 = call.getString("b64"), let data = Data(base64Encoded: b64)
        else { return call.reject("no monitor") }
        let count = min(data.count / 4, Int(buffer.frameLength) - monitorFill)
        data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            let s = raw.bindMemory(to: Int16.self)
            for i in 0..<count {
                channels[0][monitorFill + i] = Float(s[2 * i]) / 32768
                channels[1][monitorFill + i] = Float(s[2 * i + 1]) / 32768
            }
        }
        monitorFill += count
        call.resolve()
    }

    @objc func clearMonitor(_ call: CAPPluginCall) {
        monitor = nil
        monitorFill = 0
        call.resolve()
    }

    @objc func start(_ call: CAPPluginCall) {
        stopEngine()
        let startSec = call.getDouble("startSec") ?? 0
        let loop = call.getBool("loop") ?? true
        let gain = call.getFloat("gain") ?? 1
        let capSeconds = call.getDouble("capSeconds") ?? 600
        let withMonitor = call.getBool("withMonitor") ?? false
        do {
            try configureSession()
            let engine = AVAudioEngine()
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else { return call.reject("no microphone") }

            var player: AVAudioPlayerNode?
            if withMonitor, let buffer = monitor {
                let node = AVAudioPlayerNode()
                engine.attach(node)
                engine.connect(node, to: engine.mainMixerNode, format: buffer.format)
                node.volume = gain
                player = node
            }

            lock.lock()
            takeRate = format.sampleRate
            capFrames = Int(capSeconds * format.sampleRate)
            take = []
            take.reserveCapacity(min(capFrames, Int(format.sampleRate) * 300))
            firstInputHost = 0
            monitorHost = 0
            lock.unlock()

            input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, when in
                self?.capture(buffer, when)
            }
            engine.prepare()
            try engine.start()
            self.engine = engine
            self.player = player

            if let node = player, let buffer = monitor {
                let skip = max(0, Int(startSec * buffer.format.sampleRate))
                if skip > 0, skip < Int(buffer.frameLength), let tail = slice(buffer, from: skip) {
                    node.scheduleBuffer(tail, at: nil, options: [], completionHandler: nil)
                    if loop { node.scheduleBuffer(buffer, at: nil, options: .loops, completionHandler: nil) }
                } else {
                    node.scheduleBuffer(buffer, at: nil, options: loop ? .loops : [], completionHandler: nil)
                }
                let host = mach_absolute_time() + AVAudioTime.hostTime(forSeconds: 0.15)
                lock.lock(); monitorHost = host; lock.unlock()
                node.play(at: AVAudioTime(hostTime: host))
            }
            call.resolve(["bluetooth": usingBluetooth])
        } catch {
            stopEngine()
            call.reject("could not start recording: \(error.localizedDescription)")
        }
    }

    private func slice(_ source: AVAudioPCMBuffer, from start: Int) -> AVAudioPCMBuffer? {
        let count = Int(source.frameLength) - start
        guard count > 0, let out = AVAudioPCMBuffer(pcmFormat: source.format, frameCapacity: AVAudioFrameCount(count)),
              let src = source.floatChannelData, let dst = out.floatChannelData else { return nil }
        out.frameLength = AVAudioFrameCount(count)
        for c in 0..<Int(source.format.channelCount) {
            dst[c].update(from: src[c] + start, count: count)
        }
        return out
    }

    private func capture(_ buffer: AVAudioPCMBuffer, _ when: AVAudioTime) {
        guard let data = buffer.floatChannelData else { return }
        let n = Int(buffer.frameLength)
        var peak: Float = 0
        for i in 0..<n { peak = max(peak, abs(data[0][i])) }
        lock.lock()
        if firstInputHost == 0 && when.isHostTimeValid { firstInputHost = when.hostTime }
        let room = max(0, capFrames - take.count)
        take.append(contentsOf: UnsafeBufferPointer(start: data[0], count: min(n, room)))
        let full = take.count >= capFrames
        lock.unlock()
        notifyListeners("level", data: ["peak": peak, "capReached": full])
    }

    private func stopEngine() {
        guard let engine = engine else { return }
        engine.inputNode.removeTap(onBus: 0)
        player?.stop()
        engine.stop()
        self.engine = nil
        player = nil
        // Back to normal playback so the web player is at full volume again.
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
    }

    @objc func stop(_ call: CAPPluginCall) {
        let session = AVAudioSession.sharedInstance()
        let inLat = session.inputLatency
        let outLat = session.outputLatency
        let bluetooth = usingBluetooth
        stopEngine()
        lock.lock()
        let frames = take.count
        var trim = 0
        if monitorHost > 0 && firstInputHost > 0 {
            // The first beat is heard outLat after it is scheduled, and the voice sung on it
            // arrives inLat later. Everything captured before that moment is cut.
            let lead = AVAudioTime.seconds(forHostTime: monitorHost) - AVAudioTime.seconds(forHostTime: firstInputHost)
            trim = Int((lead + outLat + inLat) * takeRate)
        }
        let rate = takeRate
        lock.unlock()
        call.resolve(["frames": frames, "sampleRate": rate, "trimFrames": trim, "bluetooth": bluetooth,
                      "inLatencyMs": inLat * 1000, "outLatencyMs": outLat * 1000])
    }

    @objc func readTake(_ call: CAPPluginCall) {
        let start = max(0, call.getInt("start") ?? 0)
        let count = max(0, call.getInt("count") ?? 0)
        lock.lock()
        let end = min(take.count, start + count)
        let data = start < end ? take[start..<end].withUnsafeBufferPointer { Data(buffer: $0) } : Data()
        lock.unlock()
        call.resolve(["b64": data.base64EncodedString()])
    }

    @objc func releaseTake(_ call: CAPPluginCall) {
        lock.lock(); take = []; lock.unlock()
        call.resolve()
    }

    @objc func abort(_ call: CAPPluginCall) {
        stopEngine()
        lock.lock(); take = []; lock.unlock()
        call.resolve()
    }
}

// MARK: - Apple in-app purchases (StoreKit 2)

@objc(GemstarBillingPlugin)
public class GemstarBillingPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "GemstarBillingPlugin"
    public let jsName = "GemstarBilling"
    public let pluginMethods: [CAPPluginMethod] = [
        "products", "purchase", "acknowledge", "restore", "manage"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    private let ids = ["gemstar_starter", "gemstar_mix", "gemstar_unlimited"]

    private func token(_ result: VerificationResult<Transaction>) -> String {
        return "apple:" + result.jwsRepresentation
    }

    // Apple wants a UUID; it is built from the same email hash the server checks.
    private func uuid(fromHex hex: String) -> UUID? {
        let h = Array(hex.prefix(32))
        guard h.count == 32 else { return nil }
        let s = "\(String(h[0..<8]))-\(String(h[8..<12]))-\(String(h[12..<16]))-\(String(h[16..<20]))-\(String(h[20..<32]))"
        return UUID(uuidString: s)
    }

    @objc func products(_ call: CAPPluginCall) {
        Task {
            do {
                let list = try await Product.products(for: ids)
                call.resolve(["products": list.map { ["productId": $0.id, "price": $0.displayPrice] }])
            } catch { call.reject(error.localizedDescription) }
        }
    }

    @objc func purchase(_ call: CAPPluginCall) {
        guard let id = call.getString("productId") else { return call.reject("productId required") }
        let account = call.getString("accountId").flatMap { uuid(fromHex: $0) }
        Task { @MainActor in
            do {
                guard let product = try await Product.products(for: [id]).first else {
                    return call.reject("product not available")
                }
                var options: Set<Product.PurchaseOption> = []
                if let account = account { options.insert(.appAccountToken(account)) }
                switch try await product.purchase(options: options) {
                case .success(let result):
                    if case .verified = result { call.resolve(["purchaseToken": token(result)]) }
                    else { call.reject("unverified purchase") }
                case .userCancelled: call.resolve(["cancelled": true])
                case .pending: call.resolve(["pending": true])
                @unknown default: call.reject("unknown purchase result")
                }
            } catch { call.reject(error.localizedDescription) }
        }
    }

    // Called only after the server has saved the plan.
    @objc func acknowledge(_ call: CAPPluginCall) {
        let wanted = call.getString("purchaseToken") ?? ""
        Task {
            for await result in Transaction.unfinished {
                if case .verified(let t) = result, token(result) == wanted { await t.finish() }
            }
            call.resolve()
        }
    }

    @objc func restore(_ call: CAPPluginCall) {
        let sync = call.getBool("sync") ?? true
        Task {
            if sync { try? await AppStore.sync() }
            var found: [[String: String]] = []
            for await result in Transaction.currentEntitlements {
                if case .verified(let t) = result, ids.contains(t.productID) {
                    found.append(["productId": t.productID, "purchaseToken": token(result)])
                }
            }
            call.resolve(["purchases": found])
        }
    }

    @objc func manage(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard let scene = self.bridge?.viewController?.view.window?.windowScene else {
                return call.reject("no window")
            }
            do { try await AppStore.showManageSubscriptions(in: scene); call.resolve() }
            catch { call.reject(error.localizedDescription) }
        }
    }
}

// MARK: - Save / share exported files with the iPhone share menu

@objc(GemstarSharePlugin)
public class GemstarSharePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "GemstarSharePlugin"
    public let jsName = "GemstarShare"
    public let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "shareFile", returnType: CAPPluginReturnPromise)]

    @objc func shareFile(_ call: CAPPluginCall) {
        guard let name = call.getString("name"), let b64 = call.getString("b64"),
              let data = Data(base64Encoded: b64) else { return call.reject("name and b64 required") }
        let safe = (name as NSString).lastPathComponent
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(safe.isEmpty ? "gemstar-file" : safe)
        do { try data.write(to: url, options: .atomic) }
        catch { return call.reject(error.localizedDescription) }
        DispatchQueue.main.async {
            guard let vc = self.bridge?.viewController else { return call.reject("no window") }
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            sheet.popoverPresentationController?.sourceView = vc.view
            sheet.popoverPresentationController?.sourceRect = CGRect(x: vc.view.bounds.midX, y: vc.view.bounds.midY, width: 1, height: 1)
            sheet.completionWithItemsHandler = { _, done, _, _ in call.resolve(["completed": done]) }
            vc.present(sheet, animated: true)
        }
    }
}
