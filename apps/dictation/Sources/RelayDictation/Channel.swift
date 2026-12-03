import Foundation

/// The line protocol with Relay's main process (apps/desktop/src/main/dictation/helper.ts): one JSON
/// object per line, commands on stdin (`cmd`), events on stdout (`event`).
enum Channel {
  private static let lock = NSLock()

  static func send(_ event: String, _ fields: [String: Any] = [:]) {
    var object = fields
    object["event"] = event
    guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
    lock.lock()
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
    lock.unlock()
  }

  static func log(_ message: String) {
    FileHandle.standardError.write(Data("relay-dictation: \(message)\n".utf8))
  }

  /// Reads stdin on its own thread and hands each command to `handle` on the main queue. Relay
  /// closing the pipe (it quit or crashed) ends the helper.
  static func listen(_ handle: @escaping ([String: Any]) -> Void) {
    Thread.detachNewThread {
      while let line = readLine(strippingNewline: true) {
        guard let data = line.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { continue }
        DispatchQueue.main.async { handle(object) }
      }
      exit(0)
    }
  }
}
