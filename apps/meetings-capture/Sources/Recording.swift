// One recording: the app track (process tap, scoped to the meeting app) and the mic track
// (AVAudioEngine, no voice processing: VPIO silences a tap in the same process), both into the
// spool, plus the screen-share snapshots Relay asks for. `--replay DIR` feeds DIR/app.wav and
// DIR/mic.wav in real time instead (and DIR/share.mp4 as the shared screen), for tests that must
// not touch the Mac's audio, screen or its privacy prompts.
import AVFoundation
import CoreAudio
import Foundation

enum Health: String {
  case ok
  /// The app track has been digital silence for a minute while the app plays audio: the System
  /// Audio Recording grant is missing or the tap broke.
  case silentApp = "silent-app"
  /// The mic track stopped growing (no grant, device gone).
  case noMic = "no-mic"
  /// The call track follows the mic: the output device's own mic is recorded as the call.
  case micAsCall = "mic-as-call"
  /// The call track holds too little (or too much) audio for the time the call has run.
  case drift
  /// The call track has been silent for minutes while the mic heard Isaac.
  case silentCall = "silent-call"
  /// Most tap buffers do not carry the tap's channels, so they never reach the call track.
  case badFormat = "bad-format"
}

final class Recording {
  let dir: URL
  private(set) var meta: SpoolMeta
  let app: Track
  let mic: Track
  private let meetingApp: MeetingApp?
  private var tap: ProcessTap?
  private var engine: AVAudioEngine?
  private var engineObserver: NSObjectProtocol?
  private var replayTimer: DispatchSourceTimer?
  private let micQueue = DispatchQueue(label: "mic.setup")
  private var lastMicSamples: Int64 = 0
  private var micStalledSince: Date?
  private(set) var health: Health = .ok
  private(set) var warnings: [String] = []
  /// The capture check (Capture.swift), every `captureEvery` seconds: its last finding, the tap
  /// buffers' shape when most were unreadable, and every problem seen for the final verdict.
  static let captureEvery = 30.0
  private var capturedAt = Date()
  private var captureIssue: CaptureIssue?
  private var tapShape: String?
  private var problems: [String] = []
  /// Watchdog state (main queue): when each track last grew, when it was last restarted.
  private var watchTimer: DispatchSourceTimer?
  private var grew: [Int64] = [0, 0]
  private var grewAt: [Date] = [Date(), Date()]
  private var restartedAt: [Date] = [.distantPast, .distantPast]
  private var deviceListeners: [(AudioObjectPropertySelector, AudioObjectPropertyListenerBlock)] = []
  /// Who is talking, from the meeting app's window (`speakers.jsonl`, one sample per line).
  private var speakerWatch: SpeakerWatch?
  private let speakerQueue = DispatchQueue(label: "speakers.spool")
  private var speakerHandle: FileHandle?
  private let speakerLock = NSLock()
  private var _speakerLines = 0
  /// Screen share: where the shared content is (under `shareLock`), the frame Relay sampled last
  /// (main queue only) and the saved shots (`shots/<n>.jpg` + `shots.jsonl`, written on `shotQueue`).
  private let onShare: (Bool) -> Void
  private let shareLock = NSLock()
  private var _share: ShareRegion?
  private var _shotLines = 0
  private var shareReplay: ShareReplay?
  private var replayBegin = Date()
  private let replaying: Bool
  private var held: (seq: Int, image: CGImage, host: UInt64, t: Double, hash: String)?
  private let shotQueue = DispatchQueue(label: "share.shots", qos: .utility)
  /// Picked up again after a restart mid-call (Daemon.loadLeftovers): the spool held an earlier
  /// run's audio, so the files, not this run's loudness, are judged at the stop.
  private let resumed: Bool

  /// `onShare` runs on the main queue when sharing starts (true) or stops in the call.
  init(dir: URL, meta: SpoolMeta, app: MeetingApp?, replay: URL?, onShare: @escaping (Bool) -> Void = { _ in }) throws {
    self.dir = dir
    self.meta = meta
    meetingApp = app
    self.onShare = onShare
    replaying = replay != nil
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    meta.write(dir)
    let appTrack = try Track(id: 0, name: "app", url: dir.appendingPathComponent("app.pcm"))
    let micTrack = try Track(id: 1, name: "mic", url: dir.appendingPathComponent("mic.pcm"))
    self.app = appTrack
    mic = micTrack
    resumed = appTrack.samples > 0 || micTrack.samples > 0
    if resumed {
      // It goes on where the last run stopped; the time Relay was down is silence, so both tracks
      // stay on the wall clock, and the speaker and shot lines go on from their counts.
      let wall = Int64((nowMs() - meta.startedAt) / 1000 * Double(sampleRate))
      appTrack.pad(to: wall)
      micTrack.pad(to: wall)
      _speakerLines = Self.lineCount(speakersURL)
      _shotLines = Self.lineCount(shotsURL)
    }
    if let replay {
      try startReplay(replay)
    } else {
      startMic()
      startTap()
      startWatch()
      startSpeakers()
    }
    // The first text recognition in a process loads Vision's models (a fraction of a second once
    // cached; over a minute the first time on a busy Mac), so it happens now, not in the first save.
    // Not on `shotQueue`: stopping drains that queue, and only real saves should hold it up.
    DispatchQueue.global(qos: .utility).async { ShareShot.warmUp() }
  }

  /// Leftover spool from an earlier run (host away, helper restarted): read-only, already ended.
  init(leftover dir: URL, meta: SpoolMeta) throws {
    self.dir = dir
    self.meta = meta
    meetingApp = nil
    onShare = { _ in }
    replaying = false
    resumed = false
    app = try Track(id: 0, name: "app", url: dir.appendingPathComponent("app.pcm"))
    mic = try Track(id: 1, name: "mic", url: dir.appendingPathComponent("mic.pcm"))
    _speakerLines = Self.lineCount(speakersURL)
    _shotLines = Self.lineCount(shotsURL)
    // Spooled by a helper without the capture check, or one that died mid-call: judged from disk.
    if self.meta.capture == nil, let end = meta.endedAt {
      self.meta.capture = Capture.verdict(
        call: Loudness.of(file: app.url), mic: Loudness.of(file: mic.url), wall: (end - meta.startedAt) / 1000
      ).0
      self.meta.write(dir)
    }
  }

  var files: [URL] { [app.url, mic.url] }
  func written(_ i: Int) -> Int64 { i == 0 ? app.samples : mic.samples }
  var speakersURL: URL { dir.appendingPathComponent("speakers.jsonl") }
  /// Speaker samples written to `speakers.jsonl` so far.
  var speakerLines: Int {
    speakerLock.lock()
    defer { speakerLock.unlock() }
    return _speakerLines
  }
  var shotsURL: URL { dir.appendingPathComponent("shots.jsonl") }
  var shotsDir: URL { dir.appendingPathComponent("shots") }
  /// Shots written to `shots.jsonl` so far.
  var shotLines: Int {
    shareLock.lock()
    defer { shareLock.unlock() }
    return _shotLines
  }

  static func lineCount(_ url: URL) -> Int {
    guard let data = try? Data(contentsOf: url) else { return 0 }
    return data.reduce(0) { $0 + ($1 == 0x0A ? 1 : 0) }
  }

  // MARK: Speakers

  private func startSpeakers() {
    guard let meetingApp else { return }
    let watch = SpeakerWatch(
      app: meetingApp, onSample: { [weak self] sample, host in self?.speakerSample(sample, host) },
      onShare: { [weak self] region, matched in self?.setShare(region, matched: matched) })
    if watch.start() {
      speakerWatch = watch
    } else {
      warnings.append("speakers: Relay has no Accessibility grant, so remote speakers are told apart by voice only")
    }
  }

  /// One sample from the window, stamped with where its moment falls on the app track.
  private func speakerSample(_ s: SpeakerSample, _ host: UInt64) {
    var obj = s.json
    obj["at"] = app.sample(atHostTime: host)
    obj["t"] = nowMs()
    writeSpeakerLine(obj)
  }

  /// Appends one sample to `speakers.jsonl` (any thread).
  private func writeSpeakerLine(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else { return }
    speakerQueue.async { [self] in
      if speakerHandle == nil {
        if !FileManager.default.fileExists(atPath: speakersURL.path) {
          FileManager.default.createFile(atPath: speakersURL.path, contents: nil)
        }
        speakerHandle = try? FileHandle(forWritingTo: speakersURL)
        _ = try? speakerHandle?.seekToEnd()
      }
      guard let h = speakerHandle else { return }
      h.write(data + Data([0x0A]))
      speakerLock.lock()
      _speakerLines += 1
      speakerLock.unlock()
    }
  }

  // MARK: Screen share

  /// Whether a sample can be taken while sharing: Relay holds Screen Recording (only checked,
  /// never asked for). A replay needs none.
  var canCaptureScreen: Bool { replaying || CGPreflightScreenCaptureAccess() }

  private var share: ShareRegion? {
    shareLock.lock()
    defer { shareLock.unlock() }
    return _share
  }

  /// Where the shared content is now, or nil when nobody shares (any queue).
  private func setShare(_ region: ShareRegion?, matched: String?) {
    shareLock.lock()
    let was = _share != nil
    _share = region
    shareLock.unlock()
    DispatchQueue.main.async { [self] in
      if let matched { warn(matched) }
      if was != (region != nil), !meta.ended { onShare(region != nil) }
    }
  }

  /// Captures the shared content now and holds it as `seq` (only the latest is held); answers its
  /// change hash on the main queue.
  func sampleShare(seq: Int, done: @escaping (Result<String, ShareError>) -> Void) {
    guard !meta.ended else { return done(.failure(ShareError(reason: "the recording has ended"))) }
    guard let region = share else { return done(.failure(ShareError(reason: "nobody is sharing"))) }
    guard region.seen else { return done(.failure(ShareError(reason: "the shared content is out of sight"))) }
    // The moment of the sample on the app track, like a speaker sample's.
    let host = mach_absolute_time()
    let t = nowMs()
    let got: (Result<CGImage, ShareError>) -> Void = { [weak self] result in
      let hashed = result.map { image -> (CGImage, String) in
        let fit = ShareShot.fitted(image)
        return (fit, ShareHash.dHash(fit))
      }
      DispatchQueue.main.async {
        switch hashed {
        case .success(let (image, hash)):
          if let self, (self.held?.seq ?? Int.min) <= seq { self.held = (seq, image, host, t, hash) }
          done(.success(hash))
        case .failure(let e):
          done(.failure(e))
        }
      }
    }
    if let shareReplay {
      shareReplay.frame(at: Date().timeIntervalSince(replayBegin), done: got)
    } else {
      ShareCapture.capture(region, done: got)
    }
  }

  /// Saves the held frame `seq` as the next shot (OCR, JPEG, a `shots.jsonl` line), off the main
  /// queue; answers its number on the main queue.
  func saveShare(seq: Int, done: @escaping (Result<Int, ShareError>) -> Void) {
    guard !meta.ended else { return done(.failure(ShareError(reason: "the recording has ended"))) }
    guard let h = held, h.seq == seq else { return done(.failure(ShareError(reason: "sample \(seq) is not held"))) }
    held = nil
    let at = app.sample(atHostTime: h.host)
    shotQueue.async { [self] in
      let result = writeShot(h.image, at: at, t: h.t, hash: h.hash)
      DispatchQueue.main.async { done(result) }
    }
  }

  /// On `shotQueue`: the JPEG first, then its line, so a line always has its image.
  private func writeShot(_ image: CGImage, at: Int64, t: Double, hash: String) -> Result<Int, ShareError> {
    let n = shotLines
    guard let jpeg = ShareShot.jpeg(image) else { return .failure(ShareError(reason: "could not encode the JPEG")) }
    let ocr = ShareShot.ocr(image)
    do {
      try FileManager.default.createDirectory(at: shotsDir, withIntermediateDirectories: true)
      try jpeg.write(to: shotsDir.appendingPathComponent("\(n).jpg"), options: .atomic)
      let line: [String: Any] = ["n": n, "at": at, "t": t, "w": image.width, "h": image.height, "hash": hash, "ocr": ocr]
      let data = try JSONSerialization.data(withJSONObject: line, options: [.sortedKeys])
      if !FileManager.default.fileExists(atPath: shotsURL.path) {
        FileManager.default.createFile(atPath: shotsURL.path, contents: nil)
      }
      let fh = try FileHandle(forWritingTo: shotsURL)
      defer { try? fh.close() }
      try fh.seekToEnd()
      try fh.write(contentsOf: data + Data([0x0A]))
    } catch {
      return .failure(ShareError(reason: "spool: \(error.localizedDescription)"))
    }
    shareLock.lock()
    _shotLines += 1
    shareLock.unlock()
    return .success(n)
  }

  // MARK: Watchdog

  /// Once a second: a track that stopped growing for 2 s is restarted (the mic engine stops for good
  /// when the input device changes, e.g. AirPods connecting mid-call: 2026-11-05's no-mic), and a
  /// default device change restarts the matching side at once.
  private func startWatch() {
    let t = DispatchSource.makeTimerSource(queue: .main)
    t.schedule(deadline: .now() + 1, repeating: 1)
    t.setEventHandler { [weak self] in self?.watch() }
    watchTimer = t
    t.resume()
    for (sel, side) in [(kAudioHardwarePropertyDefaultInputDevice, 1), (kAudioHardwarePropertyDefaultOutputDevice, 0)] {
      var addr = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
      let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
        self?.restart(side, because: side == 1 ? "the default input changed" : "the default output changed")
      }
      if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, .main, block) == noErr {
        deviceListeners.append((sel, block))
      }
    }
  }

  private func watch() {
    guard !meta.ended else { return }
    let now = Date()
    for (i, track) in [app, mic].enumerated() {
      let n = track.samples
      if n != grew[i] {
        grew[i] = n
        grewAt[i] = now
      } else if now.timeIntervalSince(grewAt[i]) >= 2 {
        restart(i, because: "no audio for 2 s")
      }
    }
  }

  /// Restarts the tap (0) or the mic (1); at most once every 3 s per side.
  private func restart(_ side: Int, because why: String) {
    guard !meta.ended, replayTimer == nil, Date().timeIntervalSince(restartedAt[side]) >= 3 else { return }
    restartedAt[side] = Date()
    if side == 0 {
      tap?.stop()
      tap = nil
      startTap()
      warn("call audio: \(why); tap rebuilt")
    } else {
      stopMic()
      startMic()
      warn("mic: \(why); listening on \(defaultInputName() ?? "the default input")")
    }
  }

  private func stopMic() {
    if let o = engineObserver { NotificationCenter.default.removeObserver(o) }
    engineObserver = nil
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    engine = nil
  }

  /// A warning for Relay's log, unless it repeats the last one (a missing device retries often).
  private func warn(_ w: String) {
    if warnings.last != w { warnings.append(w) }
  }

  private func defaultInputName() -> String? {
    let id = prop(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultInputDevice, AudioObjectID(0)) ?? 0
    return id == 0 ? nil : propString(id, kAudioObjectPropertyName)
  }

  private func startTap() {
    let procs = meetingApp.map { processes(of: $0, in: audioProcesses()) } ?? []
    do {
      tap = try ProcessTap(track: app, processes: procs) { [weak self] note in
        DispatchQueue.main.async { self?.warn(note) }
      }
      if procs.isEmpty {
        meta.globalTap = true
        meta.write(dir)
        warnings.append("no audio process for \(meetingApp?.name ?? "the app"); recording everything the Mac plays")
      }
    } catch {
      warn("tap: \(error)")
    }
  }

  /// Rebuilds the tap when the app started playing from a process it does not cover (Teams moves
  /// call audio to a new helper on some joins).
  func refreshTap() {
    guard let meetingApp, engine != nil || tap != nil, !meta.ended else { return }
    let playing = processes(of: meetingApp, in: audioProcesses()).filter(\.output)
    guard !playing.isEmpty else { return }
    let covered = tap?.scope ?? []
    if !covered.isEmpty, playing.allSatisfy({ covered.contains($0.object) }) { return }
    tap?.stop()
    tap = nil
    startTap()
  }

  private func startMic() {
    // inputNode blocks while a privacy prompt is up, so the mic is set up off the main thread.
    micQueue.async { [self] in
      let begin = { [self] in
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
          DispatchQueue.main.async { self.warn("mic: no input device") }
          return
        }
        let mono = AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1)!
        input.installTap(onBus: 0, bufferSize: 1_024, format: format) { [mic] buf, when in
          guard let copy = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buf.frameLength), let src = buf.floatChannelData else { return }
          copy.frameLength = buf.frameLength
          memcpy(copy.floatChannelData![0], src[0], Int(buf.frameLength) * 4)
          mic.queue.async { mic.push(copy, hostTime: when.hostTime) }
        }
        do {
          try engine.start()
          DispatchQueue.main.async {
            guard !self.meta.ended else {
              engine.stop()
              return
            }
            self.engine = engine
            // A new default input, a format change or the device going away stops the engine for
            // good and posts this; it is listened again on whatever is the input now.
            self.engineObserver = NotificationCenter.default.addObserver(
              forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
            ) { [weak self] _ in self?.restart(1, because: "the input device changed") }
          }
        } catch {
          DispatchQueue.main.async { self.warn("mic: \(error.localizedDescription)") }
        }
      }
      switch AVCaptureDevice.authorizationStatus(for: .audio) {
      case .authorized:
        begin()
      case .notDetermined:
        AVCaptureDevice.requestAccess(for: .audio) { ok in
          if ok { self.micQueue.async(execute: begin) }
        }
      default:
        DispatchQueue.main.async { self.warn("mic: permission denied") }
      }
    }
  }

  /// DIR/app.wav and DIR/mic.wav (16 kHz mono s16) fed at real time, paced by the wall clock so a
  /// late timer tick catches up instead of slowing the recording down. DIR/speakers.jsonl, when
  /// there, is the window's samples (`at` on app.wav), written to the spool as their time comes.
  /// DIR/share.mp4 with DIR/share.json is a screen share between its `from` and `to` seconds
  /// (Share.swift's ShareReplay).
  private func startReplay(_ src: URL) throws {
    let sources = try ["app", "mic"].map { name -> AVAudioFile in
      let f = try AVAudioFile(forReading: src.appendingPathComponent("\(name).wav"), commonFormat: .pcmFormatInt16, interleaved: true)
      guard f.processingFormat.sampleRate == Double(sampleRate), f.processingFormat.channelCount == 1 else {
        throw TapError(description: "replay \(name).wav must be 16 kHz mono")
      }
      return f
    }
    let tracks = [app, mic]
    var cues: [(at: Int64, line: [String: Any])] = []
    if let text = try? String(contentsOf: src.appendingPathComponent("speakers.jsonl"), encoding: .utf8) {
      for l in text.split(separator: "\n") {
        guard let obj = try? JSONSerialization.jsonObject(with: Data(l.utf8)) as? [String: Any],
          let at = (obj["at"] as? NSNumber)?.int64Value
        else { continue }
        cues.append((at, obj))
      }
      cues.sort { $0.at < $1.at }
    }
    let begin = Date()
    replayBegin = begin
    shareReplay = ShareReplay(dir: src)
    let shareSpan = shareReplay.map { ($0.from, $0.to) }
    var sharing = false
    var fed: Int64 = 0
    let t = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "replay"))
    t.schedule(deadline: .now(), repeating: 0.1)
    t.setEventHandler {
      let due = Int64(Date().timeIntervalSince(begin) * Double(sampleRate))
      let n = Int(due - fed)
      guard n > 0 else { return }
      fed = due
      for (file, track) in zip(sources, tracks) {
        var samples = [Int16](repeating: 0, count: n)
        // Past the end of a file the track keeps going with silence, as a live track would.
        if let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(n)),
          (try? file.read(into: buf, frameCount: AVAudioFrameCount(n))) != nil, buf.frameLength > 0
        {
          for i in 0..<Int(buf.frameLength) { samples[i] = buf.int16ChannelData![0][i] }
        }
        track.queue.async { samples.withUnsafeBufferPointer { track.append($0.baseAddress!, count: n) } }
      }
      while let c = cues.first, c.at <= fed {
        cues.removeFirst()
        var line = c.line
        line["t"] = nowMs()
        self.writeSpeakerLine(line)
      }
      if let (from, to) = shareSpan {
        let s = Date().timeIntervalSince(begin)
        let on = s >= from && s < to
        if on != sharing {
          sharing = on
          self.setShare(on ? ShareRegion(rect: .zero, pid: 0) : nil, matched: nil)
        }
      }
    }
    replayTimer = t
    t.resume()
  }

  /// Re-evaluated every few seconds while recording; true when it changed.
  func checkHealth(now: Date = Date()) -> Bool {
    let before = health
    let m = mic.samples
    if m == lastMicSamples {
      if micStalledSince == nil { micStalledSince = now }
    } else {
      micStalledSince = nil
      lastMicSamples = m
    }
    let appPlaying = replayTimer != nil || meetingApp.map { processes(of: $0, in: audioProcesses()).contains(where: \.output) } ?? false
    if now.timeIntervalSince(capturedAt) >= Self.captureEvery {
      capturedAt = now
      captureIssue = Capture.live(call: app.loudness, mic: mic.loudness, wall: callWall())
      tapShape = tap?.shape.take()
    }
    if appPlaying && app.silent(forLast: 60) {
      health = .silentApp
    } else if let since = micStalledSince, now.timeIntervalSince(since) >= 10 {
      health = .noMic
    } else if tapShape != nil {
      health = .badFormat
    } else if let issue = captureIssue {
      switch issue {
      case .micAsCall: health = .micAsCall
      case .drift: health = .drift
      case .silentCall: health = .silentCall
      }
    } else {
      health = .ok
    }
    // What the files will not show at the end.
    let seen: String? = switch health {
    case .noMic: "your mic dropped out"
    case .silentApp: "the call track was digital silence while \(meta.app) played"
    case .badFormat: "the tap's \(tapShape ?? "buffers") could not be read"
    default: nil
    }
    if let seen, !problems.contains(seen) { problems.append(seen) }
    return health != before
  }

  /// The line Isaac sees for the current health (a notification while the call runs).
  var healthDetail: String {
    let name = meta.app
    switch health {
    case .ok: return "Hearing \(name) and your mic"
    case .silentApp: return "\(name) is playing but Relay hears silence. Allow System Audio Recording for Relay."
    case .noMic: return "Relay stopped hearing your mic."
    case .micAsCall:
      let who = replaying ? nil : defaultOutputName()
      return "Relay isn't hearing the other side of this call (\(who.map { "your \($0) mic" } ?? "your own mic") is being recorded instead)."
    case .drift:
      guard case .drift(let s, let w) = captureIssue else { return "Relay is losing the other side of this call." }
      return "Relay is losing the other side of this call (\(Int(s)) s of call audio in \(Int(w)) s)."
    case .silentCall:
      return "Relay isn't hearing the other side of this call (nothing from \(name) for 3 min while you talk)."
    case .badFormat:
      return "Relay can't read this call's audio (\(tapShape ?? "unreadable buffers")), so the other side may be missing."
    }
  }

  /// Seconds since the call track's first buffer (the gap fill keeps it on the wall clock from
  /// there); since the recording started when it has none.
  private func callWall() -> Double {
    let first = app.firstHostTime
    let now = mach_absolute_time()
    if first > 0, now > first { return AVAudioTime.seconds(forHostTime: now - first) }
    return Date().timeIntervalSince1970 - meta.startedAt / 1000
  }

  private func defaultOutputName() -> String? {
    let id = prop(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0)) ?? 0
    return id == 0 ? nil : propString(id, kAudioObjectPropertyName)
  }

  /// Stops capture, closes the files and marks the spool ended; `interrupted` when Relay quit or
  /// the helper is going away mid-call (the next run may go on in this spool).
  func stop(interrupted: Bool = false) {
    guard !meta.ended else { return }
    replayTimer?.cancel()
    replayTimer = nil
    tap?.stop()
    tap = nil
    watchTimer?.cancel()
    watchTimer = nil
    for (sel, block) in deviceListeners {
      var addr = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
      AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, .main, block)
    }
    deviceListeners = []
    speakerWatch?.stop()
    speakerWatch = nil
    stopMic()
    speakerQueue.sync {
      try? speakerHandle?.close()
      speakerHandle = nil
    }
    // A save Relay asked for before the stop lands in the spool before it is marked ended (the
    // uplink sends `meeting.end` only after every shot line it counts).
    shotQueue.sync {}
    held = nil
    shareLock.lock()
    _share = nil
    shareLock.unlock()
    app.close()
    mic.close()
    var tb = mach_timebase_info_data_t()
    mach_timebase_info(&tb)
    // A resumed recording keeps the first run's lead: the mic track was aligned from that start.
    if meta.micLeadMs == nil && app.firstHostTime > 0 && mic.firstHostTime > 0 {
      let ns = Double(Int64(app.firstHostTime) - Int64(mic.firstHostTime)) * Double(tb.numer) / Double(tb.denom)
      meta.micLeadMs = (ns / 1e6 * 10).rounded() / 10
    }
    meta.ended = true
    meta.interrupted = interrupted ? true : nil
    meta.endedAt = (Date().timeIntervalSince1970 * 1000).rounded()
    meta.capture = Capture.verdict(
      call: resumed ? Loudness.of(file: app.url) : app.loudness,
      mic: resumed ? Loudness.of(file: mic.url) : mic.loudness,
      wall: (meta.endedAt! - meta.startedAt) / 1000, problems: problems
    ).0
    meta.write(dir)
  }

  var seconds: Double { Double(max(app.samples, mic.samples)) / Double(sampleRate) }
}
