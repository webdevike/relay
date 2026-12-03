import Foundation
import Voz

/// Voz (NVIDIA Parakeet TDT 0.6B on the Neural Engine), the phone's recognizer. Loaded once at
/// launch: the first load downloads the model into ~/Library/Caches/desert-ant-models and pays
/// about 20 to 50 s of Neural Engine specialisation; later loads take a quarter of a second.
/// Reports `model {state: downloading|ready|failed}`.
final class Speech {
  private var loading: Task<Voz, Error>?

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

  /// Transcribes one clip; a failed load is retried on the next clip.
  func transcribe(_ clip: [Float], rate: Double) {
    guard clip.count > Int(rate * 0.2) else {
      Channel.send("transcript", ["text": ""])
      return
    }
    let task = model()
    Task {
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
