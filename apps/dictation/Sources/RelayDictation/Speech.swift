import Foundation
import Voz

/// Voz (NVIDIA Parakeet TDT 0.6B on the Neural Engine), the phone's recognizer. Loaded once at
/// launch: the first load downloads the model into ~/Library/Caches/desert-ant-models and pays
/// about 20 to 50 s of Neural Engine specialisation; later loads take a quarter of a second.
/// Reports `model {state: downloading|ready|failed}`.
///
/// While the mic is open the words are transcribed live for the indicator (Voz's LiveTranscriber
/// re-reads the audio it still holds about every second and settles words two passes agree on):
/// each change goes out as `partial {text}`. The transcript that gets typed is still one pass over
/// the whole clip on `stop`, about 50 ms for a short one and 100 ms for half a minute: the live
/// passes see less context at their edges and repeat or drop a word now and then.
/// Called on the main queue.
final class Speech {
  private var loading: Task<Voz, Error>?
  private var ready: Voz?
  private var live: LiveSession?

  func warm() {
    _ = model()
  }

  private func model() -> Task<Voz, Error> {
    if let loading { return loading }
    let downloaded = Voz.isDownloaded()
    if !downloaded { Channel.send("model", ["state": "downloading", "fraction": 0]) }
    let task = Task { () throws -> Voz in
      do {
        let last = LastPercent()
        let voz = try await Voz { progress in
          let percent = Int(progress.fraction * 100)
          guard last.advance(to: percent) else { return }
          Channel.send("model", ["state": "downloading", "fraction": progress.fraction])
        }
        // The first pass after a load is slow (seconds); pay it here, not on the first press.
        _ = try? await voz.transcribe(samples: [Float](repeating: 0, count: Int(voz.sampleRate)))
        await MainActor.run { self.ready = voz }
        Channel.send("model", ["state": "ready"])
        return voz
      } catch {
        Channel.log("voz load failed: \(error)")
        Channel.send("model", ["state": "failed", "message": "\(error)"])
        throw error
      }
    }
    loading = task
    return task
  }

  /// The mic just opened: starts a live session when the model is ready. Returns where the
  /// recorder hands each tap buffer (any thread), or nil to keep the whole clip for `finish`.
  func begin() -> (([Float], Double) -> Void)? {
    live?.close()
    guard let ready else {
      live = nil
      return nil
    }
    let session = LiveSession(voz: ready)
    live = session
    return session.feed
  }

  /// The mic was discarded: no transcript comes.
  func cancel() {
    live?.close()
    live = nil
  }

  /// The mic closed: sends the transcript of the whole clip.
  func finish(_ clip: [Float], rate: Double) {
    let session = live
    live = nil
    session?.cancel()
    guard clip.count > Int(rate * 0.2) else {
      session?.close()
      Channel.send("transcript", ["text": ""])
      return
    }
    let task = model()
    Task {
      defer { session?.close() }
      do {
        let voz = try await task.value
        let text = try await voz.transcribe(samples: clip, sampleRate: rate).text
        Channel.send("transcript", ["text": text.trimmingCharacters(in: .whitespacesAndNewlines)])
      } catch {
        await MainActor.run {
          if self.loading == task { self.loading = nil }
        }
        Channel.log("transcribe failed: \(error)")
        Channel.send("error", ["stage": "transcribe", "message": "Speech to text failed."])
      }
    }
  }
}

/// One press's live transcription. Tap buffers go in through `feed` from the audio thread, in
/// order; every change of the words goes out as `partial` until `cancel`. Cancelling runs no pass
/// of its own (at most the one already running finishes), so the whole-clip pass does not queue
/// behind one; `close` afterwards lets the transcriber wind down and free its audio.
private final class LiveSession: @unchecked Sendable {
  private let live: LiveTranscriber
  private let chunks: AsyncStream<([Float], Double)>.Continuation
  private let cancelled = Flag()

  init(voz: Voz) {
    let live = voz.liveTranscriber()
    self.live = live
    let (stream, chunks) = AsyncStream<([Float], Double)>.makeStream()
    self.chunks = chunks
    // One consumer, so the audio reaches the transcriber in tap order.
    Task { [cancelled] in
      for await (samples, rate) in stream where !cancelled.isSet {
        await live.append(samples, sampleRate: rate)
      }
    }
    Task { [cancelled] in
      var shown = ""
      for await update in live.updates {
        if cancelled.isSet { return }
        let text = Self.display(update.committedWords + update.tentativeWords)
        guard text != shown else { continue }
        shown = text
        Channel.send("partial", ["text": text])
      }
    }
  }

  /// The words as one line, a word the session repeated where a pass re-read the last settled one
  /// ("the the") said once. Display only.
  private static func display(_ words: [Word]) -> String {
    var out: [String] = []
    var last = ""
    for word in words {
      let key = word.text.lowercased().trimmingCharacters(in: .punctuationCharacters)
      if key == last, !key.isEmpty { continue }
      last = key
      out.append(word.text)
    }
    return out.joined(separator: " ")
  }

  func feed(_ samples: [Float], rate: Double) {
    chunks.yield((samples, rate))
  }

  func cancel() {
    cancelled.set()
    chunks.finish()
  }

  /// Ends the session's stream (its last pass is wasted work, done when nothing waits on Voz).
  func close() {
    cancel()
    Task { [live] in await live.finish() }
  }
}

private final class Flag: @unchecked Sendable {
  private let lock = NSLock()
  private var value = false

  var isSet: Bool {
    lock.lock()
    defer { lock.unlock() }
    return value
  }

  func set() {
    lock.lock()
    value = true
    lock.unlock()
  }
}

/// Download progress arrives on any thread; one event per whole percent is plenty.
private final class LastPercent: @unchecked Sendable {
  private let lock = NSLock()
  private var value = -1

  func advance(to percent: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard percent != value else { return false }
    value = percent
    return true
  }
}
