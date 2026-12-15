// Draws Relay Fresh's icon: Relay's icon with a "FRESH" badge, so the two apps never look alike in
// the Dock or Finder. Usage: swift scripts/fresh-icon.swift resources/icon.png out.png
import AppKit

let args = CommandLine.arguments
guard args.count == 3, let base = NSImage(contentsOfFile: args[1]) else {
  FileHandle.standardError.write("usage: fresh-icon.swift <icon.png> <out.png>\n".data(using: .utf8)!)
  exit(2)
}
let size = 1024
let rep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4,
  hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
base.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
let badge = NSRect(x: 150, y: 110, width: 724, height: 210)
NSColor(calibratedRed: 0.98, green: 0.55, blue: 0.13, alpha: 1).setFill()
NSBezierPath(roundedRect: badge, xRadius: 105, yRadius: 105).fill()
let text = NSAttributedString(string: "FRESH", attributes: [
  .font: NSFont.systemFont(ofSize: 150, weight: .heavy),
  .foregroundColor: NSColor.white,
  .kern: 8,
])
let t = text.size()
text.draw(at: NSPoint(x: badge.midX - t.width / 2, y: badge.midY - t.height / 2))
NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: args[2]))
