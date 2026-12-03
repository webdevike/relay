import AppKit
import ApplicationServices

/// Types text into whatever field has focus in the frontmost app: the text goes on the pasteboard,
/// Cmd+V is posted, and the pasteboard gets its old contents back once the app has read it (unless
/// something else was copied meanwhile). `submit` posts Return after it. Posting keys needs
/// Accessibility. The text is marked transient so clipboard managers skip it.
final class Paster {
  private static let vKey: CGKeyCode = 9
  private static let returnKey: CGKeyCode = 36
  /// How long the frontmost app gets to read the pasteboard before it is restored.
  private static let restoreAfter: TimeInterval = 0.5

  func paste(_ text: String, submit: Bool) {
    guard AXIsProcessTrusted() else {
      Channel.send("error", ["stage": "paste", "message": "Relay needs Accessibility to type into other apps."])
      return
    }
    let board = NSPasteboard.general
    let saved: [[(NSPasteboard.PasteboardType, Data)]] = (board.pasteboardItems ?? []).map { item in
      item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }
    }
    board.clearContents()
    board.setString(text, forType: .string)
    board.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
    let ours = board.changeCount

    Self.key(Self.vKey, flags: .maskCommand)
    if submit {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { Self.key(Self.returnKey, flags: []) }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.restoreAfter) {
      if board.changeCount == ours {
        board.clearContents()
        let items = saved.map { pairs -> NSPasteboardItem in
          let item = NSPasteboardItem()
          for (type, data) in pairs { item.setData(data, forType: type) }
          return item
        }
        if !items.isEmpty { board.writeObjects(items) }
      }
      Channel.send("pasted")
    }
  }

  private static func key(_ code: CGKeyCode, flags: CGEventFlags) {
    let source = CGEventSource(stateID: .hidSystemState)
    for down in [true, false] {
      guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
      // Exactly these modifiers, whatever is physically held (fn may still be down).
      event.flags = flags
      event.post(tap: .cghidEventTap)
    }
  }
}
