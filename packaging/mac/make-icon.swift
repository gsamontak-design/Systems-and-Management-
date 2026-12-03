// Draws SAM's app icon (a rounded green square with an "S") as a 1024 x 1024 PNG.
// Usage: swift make-icon.swift <out.png>
import AppKit

let size = 1024.0
let image = NSImage(size: NSSize(width: size, height: size))
image.lockFocus()
let inset = size * 0.1
let rect = NSRect(x: inset, y: inset, width: size - 2 * inset, height: size - 2 * inset)
let shape = NSBezierPath(roundedRect: rect, xRadius: size * 0.18, yRadius: size * 0.18)
let gradient = NSGradient(
    starting: NSColor(calibratedRed: 0.20, green: 0.55, blue: 0.45, alpha: 1),
    ending: NSColor(calibratedRed: 0.10, green: 0.36, blue: 0.30, alpha: 1))
gradient?.draw(in: shape, angle: -90)
let style = NSMutableParagraphStyle()
style.alignment = .center
let font = NSFont.systemFont(ofSize: size * 0.5, weight: .bold)
let text = NSAttributedString(
    string: "S",
    attributes: [.font: font, .foregroundColor: NSColor.white, .paragraphStyle: style])
let textSize = text.size()
text.draw(in: NSRect(x: rect.minX, y: rect.midY - textSize.height / 2, width: rect.width, height: textSize.height))
image.unlockFocus()

guard let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
    let png = bitmap.representation(using: .png, properties: [:])
else { fatalError("could not draw the icon") }
try png.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
