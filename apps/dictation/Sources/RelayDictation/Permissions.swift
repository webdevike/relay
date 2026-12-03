import AVFoundation
import ApplicationServices

/// Microphone and Accessibility, both charged to Relay (the helper is its plain-spawned child).
/// Only the system prompts ask; nothing here edits the privacy database.
enum Permissions {
  static func microphone() -> String {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: return "granted"
    case .notDetermined: return "undetermined"
    default: return "denied"
    }
  }

  static func report() {
    Channel.send("permissions", ["accessibility": AXIsProcessTrusted(), "microphone": microphone()])
  }

  /// Shows the system's Accessibility prompt (it only appears while Relay is not trusted) and the
  /// microphone prompt (only while undecided), then reports.
  static func request() {
    let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
    _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
      AVCaptureDevice.requestAccess(for: .audio) { _ in
        DispatchQueue.main.async { report() }
      }
    }
    report()
  }
}
