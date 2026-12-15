import AVFoundation

/// The microphone while Relay's machine is listening: records into memory, reports `level`
/// (0..1, about 15 a second) for the indicator, hands every buffer to `feed` as it arrives (the
/// live transcription, Speech.swift) and the whole clip over on `stop`. `start`, `stop` and
/// `cancel` run in call order on one serial queue, so a quick tap can never leave the mic open.
final class Recorder {
  private let queue = DispatchQueue(label: "relay.dictation.recorder", qos: .userInitiated)
  private let lock = NSLock()
  private var engine: AVAudioEngine?
  private var samples: [Float] = []
  private var sampleRate: Double = 0
  private var buffersSinceLevel = 0
  private var feed: (([Float], Double) -> Void)?
  /// Bench and dev runs only: `RELAY_DICTATION_FIXTURE=<audio file>` plays that file in real time
  /// in place of the microphone, through the same path from here on (bench.ts).
  private let fixture = ProcessInfo.processInfo.environment["RELAY_DICTATION_FIXTURE"]
  private var fixtureTimer: DispatchSourceTimer?

  func start(feed: (([Float], Double) -> Void)?) {
    if let fixture {
      queue.async { self.openFixture(fixture, feed: feed) }
      return
    }
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      queue.async { self.open(feed: feed) }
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

  private func open(feed: (([Float], Double) -> Void)?) {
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
    self.feed = feed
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

  private func openFixture(_ path: String, feed: (([Float], Double) -> Void)?) {
    _ = close()
    guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: path)) else {
      Channel.send("error", ["stage": "record", "message": "No fixture at \(path)."])
      return
    }
    let format = file.processingFormat
    lock.lock()
    samples.removeAll(keepingCapacity: true)
    sampleRate = format.sampleRate
    buffersSinceLevel = 0
    self.feed = feed
    lock.unlock()
    // A mic buffer's worth at a time, kept to the wall clock so a late tick catches up.
    let frames: AVAudioFrameCount = 1024
    let opened = DispatchTime.now()
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(
      deadline: .now(), repeating: Double(frames) / format.sampleRate, leeway: .milliseconds(1))
    timer.setEventHandler { [weak self] in
      let elapsed = Double(DispatchTime.now().uptimeNanoseconds - opened.uptimeNanoseconds) / 1e9
      let due = min(file.length, AVAudioFramePosition(elapsed * format.sampleRate))
      while file.framePosition < due,
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames),
        (try? file.read(into: buffer, frameCount: min(frames, AVAudioFrameCount(due - file.framePosition)))) != nil
      {
        self?.ingest(buffer)
      }
    }
    fixtureTimer = timer
    timer.resume()
  }

  private func close() -> ([Float], Double) {
    fixtureTimer?.cancel()
    fixtureTimer = nil
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
      self.engine = nil
    }
    lock.lock()
    let clip = samples
    let rate = sampleRate
    samples = []
    feed = nil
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
    let feed = self.feed
    let rate = sampleRate
    lock.unlock()
    feed?(Array(mono), rate)
    if emit {
      // RMS in dBFS, mapped as on the phone so normal speech spans most of 0..1.
      let rms = (energy / Float(frames)).squareRoot()
      let db = 20 * log10(max(rms, 1e-6))
      Channel.send("level", ["value": min(1, max(0, (db + 50) / 40))])
    }
  }
}
