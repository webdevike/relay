import AppKit
import ApplicationServices

/// Watches the fn (Globe) key system-wide. Chromium never sees fn, so Relay cannot. Reports
/// `fn {down}` and `chord` (another key or modifier while fn is held: fn used as a modifier, as in
/// fn+arrow, which must cancel dictation). Timing (tap, hold, double tap) is Relay's machine's job.
///
/// Global key monitors only deliver once Relay has Accessibility. Until then this checks every 2 s
/// and installs the monitors again the moment the grant appears, so no relaunch is needed.
final class FnMonitor {
  /// kVK_Function; newer Apple keyboards report the Globe key as 179.
  private static let fnKeyCodes: Set<UInt16> = [63, 179]

  private var monitor: Any?
  private var trustTimer: Timer?
  private var fnDown = false
  private var trusted = AXIsProcessTrusted()
  private(set) var on = false

  func setOn(_ value: Bool) {
    guard value != on else { return }
    on = value
    if value {
      install()
      trustTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
        self?.checkTrust()
      }
    } else {
      trustTimer?.invalidate()
      trustTimer = nil
      remove()
    }
  }

  private func checkTrust() {
    let now = AXIsProcessTrusted()
    guard now != trusted else { return }
    trusted = now
    Permissions.report()
    if now && on { install() }
  }

  private func install() {
    remove()
    monitor = NSEvent.addGlobalMonitorForEvents(matching: [.flagsChanged, .keyDown]) { [weak self] event in
      self?.handle(event)
    }
  }

  private func remove() {
    if let monitor { NSEvent.removeMonitor(monitor) }
    monitor = nil
    if fnDown {
      fnDown = false
      Channel.send("fn", ["down": false])
    }
  }

  private func handle(_ event: NSEvent) {
    if event.type == .flagsChanged && Self.fnKeyCodes.contains(event.keyCode) {
      let down = event.modifierFlags.contains(.function)
      guard down != fnDown else { return }
      fnDown = down
      Channel.send("fn", ["down": down])
      return
    }
    // fn held and anything else pressed: fn is a modifier here, not a dictation key.
    if fnDown { Channel.send("chord") }
  }
}
