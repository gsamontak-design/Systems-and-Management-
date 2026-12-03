#!/bin/bash
# Builds SAM.app and SAM.dmg in dist-mac/ (run on a Mac with Node and the Xcode command line
# tools): npm run package:mac
# The app is signed "ad hoc" (free). Without Apple's paid notarization, the first open on
# another Mac needs right-click > Open.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
OUT="$ROOT/dist-mac"
APP="$OUT/SAM.app"
VERSION="$(node -p "require('./package.json').version")"
BUILD="$(date +%Y%m%d%H%M)"
ARCH="$(uname -m)"

echo "1/6 Building SAM"
npm run build >/dev/null

echo "2/6 Bundling the server, the MCP connector and the screens"
rm -rf "$OUT"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
node --experimental-strip-types --no-warnings scripts/bundle-app.ts "$APP/Contents/Resources/app"

echo "3/6 Adding Node $(node --version) ($ARCH)"
cp "$(node -p 'process.execPath')" "$APP/Contents/Resources/node"
chmod 755 "$APP/Contents/Resources/node"

echo "4/6 Compiling the Mac window"
swiftc -O -target "$ARCH-apple-macos13.0" -o "$APP/Contents/MacOS/SAM" packaging/mac/SAM.swift
sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$BUILD/" packaging/mac/Info.plist >"$APP/Contents/Info.plist"
printf 'APPL????' >"$APP/Contents/PkgInfo"

echo "5/6 Drawing the icon"
ICONS="$OUT/icon.iconset"
mkdir -p "$ICONS"
swift packaging/mac/make-icon.swift "$OUT/icon.png"
for s in 16 32 128 256 512; do
  sips -z $s $s "$OUT/icon.png" --out "$ICONS/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) "$OUT/icon.png" --out "$ICONS/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONS" -o "$APP/Contents/Resources/SAM.icns"
rm -rf "$ICONS" "$OUT/icon.png"

echo "6/6 Signing and making the disk image"
codesign --force --sign - "$APP/Contents/Resources/node"
for f in "$APP"/Contents/Resources/app/node_modules/better-sqlite3/prebuilds/darwin-*.node; do
  codesign --force --sign - "$f"
done
codesign --force --sign - "$APP"
codesign --verify --strict "$APP"
STAGE="$OUT/dmg"
mkdir -p "$STAGE"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
hdiutil create -quiet -volname SAM -srcfolder "$STAGE" -ov -format UDZO "$OUT/SAM.dmg"
rm -rf "$STAGE"
echo "Done: $APP and $OUT/SAM.dmg ($(du -sh "$OUT/SAM.dmg" | cut -f1))"
