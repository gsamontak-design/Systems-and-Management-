// Draws SAM's app icon (the two-drop "S" mark, white on a black rounded square) as a 1024 x 1024 PNG.
// The mark's shapes match packages/web/src/logo.tsx (drawn in the same 1047 x 1008 artboard).
// Usage: swift make-icon.swift <out.png>
import AppKit

let size = 1024.0
let image = NSImage(size: NSSize(width: size, height: size))
image.lockFocus()
let inset = size * 0.1
let rect = NSRect(x: inset, y: inset, width: size - 2 * inset, height: size - 2 * inset)
let shape = NSBezierPath(roundedRect: rect, xRadius: size * 0.18, yRadius: size * 0.18)
let gradient = NSGradient(
    starting: NSColor(calibratedWhite: 0.13, alpha: 1),
    ending: NSColor(calibratedWhite: 0.0, alpha: 1))
gradient?.draw(in: shape, angle: -90)

/// One drop: a circle with a point, in the artboard's y-down units.
func drop(_ path: NSBezierPath, cx: Double, cy: Double, r: Double, tipX: Double, tipY: Double) {
    let d = hypot(tipX - cx, tipY - cy)
    let a = acos(r / d)
    let base = atan2(tipY - cy, tipX - cx)
    let p1 = NSPoint(x: cx + r * cos(base + a), y: cy + r * sin(base + a))
    let p2 = NSPoint(x: cx + r * cos(base - a), y: cy + r * sin(base - a))
    path.move(to: p1)
    path.line(to: NSPoint(x: tipX, y: tipY))
    path.line(to: p2)
    let deg = 180.0 / Double.pi
    path.appendArc(
        withCenter: NSPoint(x: cx, y: cy), radius: r,
        startAngle: (base - a) * deg, endAngle: (base + a) * deg - 360, clockwise: true)
    path.close()
}

let mark = NSBezierPath()
drop(mark, cx: 423, cy: 340, r: 165, tipX: 790, tipY: 340)
drop(mark, cx: 632, cy: 667, r: 165, tipX: 268, tipY: 667)
// The mark spans x 258...798 and y 175...832; centre it in the square at 56% of its width.
let scale = rect.width * 0.56 / 540
var t = AffineTransform()
t.translate(x: size / 2, y: size / 2)
t.scale(x: scale, y: -scale)  // flip: the artboard is y-down, AppKit is y-up
t.translate(x: -528, y: -503.5)
mark.transform(using: t)
NSColor.white.setFill()
mark.fill()
image.unlockFocus()

guard let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
    let png = bitmap.representation(using: .png, properties: [:])
else { fatalError("could not draw the icon") }
try png.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
