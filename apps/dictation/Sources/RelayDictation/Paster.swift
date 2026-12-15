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
  private typealias Saved = [[(NSPasteboard.PasteboardType, Data)]]
  /// The pasteboard as it was before a paste whose restore has not run yet, and which paste that
  /// restore belongs to: a second dictation inside the restore delay must put back the original,
  /// not the first dictation's words.
  private var pending: (saved: Saved, paste: Int, changeCount: Int)?
  private var pastes = 0

  func paste(_ text: String, submit: Bool) {
    guard AXIsProcessTrusted() else {
      Channel.send("error", ["stage": "paste", "message": "Relay needs Accessibility to type into other apps."])
      return
    }
    let board = NSPasteboard.general
    // Still holding the last paste's words (nothing copied since): its saved contents are the real ones.
    let saved: Saved =
      pending.flatMap { $0.changeCount == board.changeCount ? $0.saved : nil }
      ?? (board.pasteboardItems ?? []).map { item in
        item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }
      }
    pastes += 1
    let paste = pastes
    board.clearContents()
    board.setString(text, forType: .string)
    board.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
    let ours = board.changeCount
    pending = (saved, paste, ours)

    Self.key(Self.vKey, flags: .maskCommand)
    // `pasted` goes as soon as the keys are posted: the words are in, and Relay's indicator
    // should not wait out the pasteboard restore.
    if submit {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
        Self.key(Self.returnKey, flags: [])
        Channel.send("pasted")
      }
    } else {
      Channel.send("pasted")
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.restoreAfter) {
      // A later paste took over the restore.
      guard self.pending?.paste == paste else { return }
      self.pending = nil
      if board.changeCount == ours {
        board.clearContents()
        let items = saved.map { pairs -> NSPasteboardItem in
          let item = NSPasteboardItem()
          for (type, data) in pairs { item.setData(data, forType: type) }
          return item
        }
        if !items.isEmpty { board.writeObjects(items) }
      }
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
