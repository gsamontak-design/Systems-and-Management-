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
# SAM's own AI engine: llama.cpp's llama-server (MIT), a pinned official release.
LLAMA_BUILD="b13023"
LLAMA_SHA256_arm64="aa01858e84cb7fd320f0f99283acdccc39e715d3b49c3fc3c93649bfb1ed76a4"
LLAMA_SHA256_x86_64="ce8e82f1ebbbc77b4759a9831294ec351f5986233cc302481d41c06ff29f27b4"

echo "1/7 Building SAM"
npm run build >/dev/null

echo "2/7 Bundling the server, the MCP connector and the screens"
rm -rf "$OUT"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
node --experimental-strip-types --no-warnings scripts/bundle-app.ts "$APP/Contents/Resources/app"

echo "3/7 Adding Node $(node --version) ($ARCH)"
cp "$(node -p 'process.execPath')" "$APP/Contents/Resources/node"
chmod 755 "$APP/Contents/Resources/node"

echo "4/7 Adding the AI engine (llama.cpp $LLAMA_BUILD)"
LLAMA_ARCH="$([ "$ARCH" = arm64 ] && echo arm64 || echo x64)"
LLAMA_SUM_VAR="LLAMA_SHA256_$ARCH"
LLAMA_TGZ="$ROOT/.engine-cache/llama-$LLAMA_BUILD-bin-macos-$LLAMA_ARCH.tar.gz"
if [ ! -f "$LLAMA_TGZ" ]; then
  mkdir -p "$ROOT/.engine-cache"
  curl -fsSL -o "$LLAMA_TGZ.part" \
    "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_BUILD/llama-$LLAMA_BUILD-bin-macos-$LLAMA_ARCH.tar.gz"
  mv "$LLAMA_TGZ.part" "$LLAMA_TGZ"
fi
if [ "$(shasum -a 256 "$LLAMA_TGZ" | cut -d' ' -f1)" != "${!LLAMA_SUM_VAR}" ]; then
  rm -f "$LLAMA_TGZ"
  echo "The llama.cpp download does not match its fingerprint; run again." >&2
  exit 1
fi
ENGINE_TMP="$OUT/engine"
mkdir -p "$ENGINE_TMP" "$APP/Contents/Resources/ai"
tar -xzf "$LLAMA_TGZ" -C "$ENGINE_TMP"
# Only the server and the libraries it loads (the rest are developer tools).
cp -a "$ENGINE_TMP/llama-$LLAMA_BUILD/llama-server" "$ENGINE_TMP/llama-$LLAMA_BUILD/"*.dylib \
  "$APP/Contents/Resources/ai/"
cp "$ENGINE_TMP/llama-$LLAMA_BUILD/LICENSE" "$APP/Contents/Resources/ai/LICENSE-llama.cpp"
rm -rf "$ENGINE_TMP"

echo "5/7 Compiling the Mac window"
swiftc -O -target "$ARCH-apple-macos13.0" -o "$APP/Contents/MacOS/SAM" packaging/mac/SAM.swift
# Writes down recordings with macOS's own speech recognition (macOS 26 and newer).
swiftc -O -target "$ARCH-apple-macos13.0" -o "$APP/Contents/Resources/SamSpeech" packaging/mac/SamSpeech.swift
sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$BUILD/" packaging/mac/Info.plist >"$APP/Contents/Info.plist"
printf 'APPL????' >"$APP/Contents/PkgInfo"

echo "6/7 Drawing the icon"
ICONS="$OUT/icon.iconset"
mkdir -p "$ICONS"
swift packaging/mac/make-icon.swift "$OUT/icon.png"
for s in 16 32 128 256 512; do
  sips -z $s $s "$OUT/icon.png" --out "$ICONS/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) "$OUT/icon.png" --out "$ICONS/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONS" -o "$APP/Contents/Resources/SAM.icns"
rm -rf "$ICONS" "$OUT/icon.png"

echo "7/7 Signing and making the disk image"
codesign --force --sign - "$APP/Contents/Resources/node"
codesign --force --sign - "$APP/Contents/Resources/SamSpeech"
for f in "$APP"/Contents/Resources/ai/llama-server "$APP"/Contents/Resources/ai/*.dylib; do
  [ -L "$f" ] || codesign --force --sign - "$f"
done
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
