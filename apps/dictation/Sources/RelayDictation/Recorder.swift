import AVFoundation

/// The microphone while Relay's machine is listening: records into memory, reports `level`
/// (0..1, about 15 a second) for the indicator, and hands the whole clip over on `stop`. Voz
/// transcribes finished audio, as on the phone (VozDictationModule.swift). `start`, `stop` and
/// `cancel` run in call order on one serial queue, so a quick tap can never leave the mic open.
final class Recorder {
  private let queue = DispatchQueue(label: "relay.dictation.recorder", qos: .userInitiated)
  private let lock = NSLock()
  private var engine: AVAudioEngine?
  private var samples: [Float] = []
  private var sampleRate: Double = 0
  private var buffersSinceLevel = 0

  func start() {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      queue.async { self.open() }
    case .notDetermined:
      // The first press asks; the words spoken while the prompt is up are not recorded.
      AVCaptureDevice.requestAccess(for: .audio) { granted in
        Permissions.report()
        if !granted { Channel.send("error", ["stage": "record", "message": "Microphone is off for Relay."]) }
      }
      Channel.send("error", ["stage": "record", "message": "Allow the microphone, then try again."])
    default:
      Channel.send("error", ["stage": "record", "message": "Microphone is off for Relay."])
    }
  }

  /// Stops the mic and returns the clip (mono) with its sample rate.
  func stop(_ done: @escaping ([Float], Double) -> Void) {
    queue.async {
      let (clip, rate) = self.close()
      done(clip, rate)
    }
  }

  func cancel() {
    queue.async { _ = self.close() }
  }

  private func open() {
    _ = close()
    let engine = AVAudioEngine()
    let input = engine.inputNode
    // The device's own format: the node's output format can lag a device switch, and a tap in a
    // format the hardware does not match raises an Objective-C exception that ends the process.
    let format = input.inputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      Channel.send("error", ["stage": "record", "message": "No microphone found."])
      return
    }
    lock.lock()
    samples.removeAll(keepingCapacity: true)
    sampleRate = format.sampleRate
    buffersSinceLevel = 0
    lock.unlock()
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
      self?.ingest(buffer)
    }
    self.engine = engine
    engine.prepare()
    do {
      try engine.start()
    } catch {
      _ = close()
      Channel.send("error", ["stage": "record", "message": "The microphone did not start."])
    }
  }

  private func close() -> ([Float], Double) {
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
      self.engine = nil
    }
    lock.lock()
    let clip = samples
    let rate = sampleRate
    samples = []
    lock.unlock()
    return (clip, rate)
  }

  private func ingest(_ buffer: AVAudioPCMBuffer) {
    guard let channels = buffer.floatChannelData else { return }
    let frames = Int(buffer.frameLength)
    if frames == 0 { return }
    let mono = UnsafeBufferPointer(start: channels[0], count: frames)
    var energy: Float = 0
    for sample in mono { energy += sample * sample }
    lock.lock()
    samples.append(contentsOf: mono)
    buffersSinceLevel += 1
    let emit = buffersSinceLevel >= 3
    if emit { buffersSinceLevel = 0 }
    lock.unlock()
    if emit {
      // RMS in dBFS, mapped as on the phone so normal speech spans most of 0..1.
      let rms = (energy / Float(frames)).squareRoot()
      let db = 20 * log10(max(rms, 1e-6))
      Channel.send("level", ["value": min(1, max(0, (db + 50) / 40))])
    }
  }
}
