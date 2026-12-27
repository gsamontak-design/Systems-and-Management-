#!/bin/bash
# Builds SAM.app and SAM.dmg in dist-mac/ (run on a Mac with Node and the Xcode command line
# tools): npm run package:mac
# The app is signed "ad hoc" (free). Without Apple's paid notarization, the first open on
# another Mac needs System Settings > Privacy & Security > Open Anyway.
#
# All of these may be left out (docs/releasing.md explains them):
#   SAM_ARCH=x86_64          makes the app for Intel Macs, in dist-mac-intel/
#   SAM_UPDATE_URL=https://  where the app looks for new versions
#   SAM_SUPPORT_EMAIL=…     where "Get help" in the app writes to (default help@samontak.com)
#   SAM_SIGN_NAME="Developer ID Application: ..."   signs with the owner's Apple certificate
#   SAM_NOTARY_PROFILE=name  has Apple check it, with a profile saved by xcrun notarytool
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
ARCH="${SAM_ARCH:-$(uname -m)}"
OUT="$ROOT/dist-mac"
[ "$ARCH" = "$(uname -m)" ] || OUT="$ROOT/dist-mac-intel"
APP="$OUT/SAM.app"
# The day it was made. The build number (down to the minute) tells two of one day apart.
BUILD="$(date +%Y%m%d%H%M)"
VERSION="${BUILD:0:4}.$((10#${BUILD:4:2})).$((10#${BUILD:6:2}))"
SIGN="${SAM_SIGN_NAME:--}"
# Node for the other kind of Mac: pinned, from nodejs.org's own SHASUMS256.txt.
NODE_X64="node-v22.23.1-darwin-x64"
NODE_X64_SHA256="b8da981b8a0b1241b70249204916da76c63573ddf5814dbd2d1e41069105cb81"
# SAM's own AI engine: llama.cpp's llama-server (MIT), a pinned official release.
LLAMA_BUILD="b13023"
LLAMA_SHA256_arm64="aa01858e84cb7fd320f0f99283acdccc39e715d3b49c3fc3c93649bfb1ed76a4"
LLAMA_SHA256_x86_64="ce8e82f1ebbbc77b4759a9831294ec351f5986233cc302481d41c06ff29f27b4"

LLAMA_ARCH="$([ "$ARCH" = arm64 ] && echo arm64 || echo x64)"
LLAMA_SUM_VAR="LLAMA_SHA256_$ARCH"
LLAMA_TGZ="$ROOT/.engine-cache/llama-$LLAMA_BUILD-bin-macos-$LLAMA_ARCH.tar.gz"
LLAMA_URL="https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_BUILD/$(basename "$LLAMA_TGZ")"
NODE_TGZ="$ROOT/.engine-cache/$NODE_X64.tar.gz"

stop() {
  echo "$1" >&2
  exit 1
}
sum() { shasum -a 256 "$1" | cut -d' ' -f1; }

# Everything that can be wrong is checked first, before anything is built or replaced.
if [ "$ARCH" != "$(uname -m)" ]; then
  [ "$ARCH" = x86_64 ] || stop "SAM_ARCH can only be x86_64, on a Mac with an Apple chip."
  for need in "$NODE_TGZ|https://nodejs.org/dist/v22.23.1/$NODE_X64.tar.gz|$NODE_X64_SHA256" \
    "$LLAMA_TGZ|$LLAMA_URL|${!LLAMA_SUM_VAR}"; do
    IFS='|' read -r file url want <<<"$need"
    [ -f "$file" ] || stop "A file for Intel Macs is missing. Download it yourself from
  $url
and put it at
  $file"
    [ "$(sum "$file")" = "$want" ] || stop "$file does not match its fingerprint. Delete it and download it again from $url"
  done
  [ -f node_modules/better-sqlite3/prebuilds/darwin-x64.node ] || stop "The database part for Intel Macs is missing: run npm install."
fi
if [ -n "${SAM_NOTARY_PROFILE:-}" ] && [ "$SIGN" = - ]; then
  stop "SAM_NOTARY_PROFILE also needs SAM_SIGN_NAME: Apple only checks apps signed with a certificate."
fi
case "${SAM_UPDATE_URL:-}" in "" | https://*) ;; *) stop "SAM_UPDATE_URL must start with https://" ;; esac

echo "1/7 Building SAM"
npm run build >/dev/null

echo "2/7 Bundling the server, the MCP connector and the screens"
rm -rf "$OUT"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
node --experimental-strip-types --no-warnings scripts/bundle-app.ts "$APP/Contents/Resources/app"

# Which SAM this is, for Settings > Updates.
SAM_V="$VERSION" SAM_B="$BUILD" SAM_A="$ARCH" node -e '
  const fs = require("node:fs");
  const lines = (f) => fs.readFileSync(f, "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "");
  fs.writeFileSync(process.argv[1], JSON.stringify({
    version: process.env.SAM_V, build: process.env.SAM_B, arch: process.env.SAM_A,
    address: process.env.SAM_UPDATE_URL ?? "",
    publicKey: lines("packaging/update-key.pub").join(""),
    news: lines("packaging/whats-new.txt"),
    support: process.env.SAM_SUPPORT_EMAIL ?? "help@samontak.com",
  }));' "$APP/Contents/Resources/app/release.json"

if [ "$ARCH" = "$(uname -m)" ]; then
  echo "3/7 Adding Node $(node --version) ($ARCH)"
  cp "$(node -p 'process.execPath')" "$APP/Contents/Resources/node"
else
  echo "3/7 Adding $NODE_X64"
  tar -xzf "$NODE_TGZ" -C "$OUT" "$NODE_X64/bin/node"
  mv "$OUT/$NODE_X64/bin/node" "$APP/Contents/Resources/node"
  rm -rf "${OUT:?}/$NODE_X64"
fi
chmod 755 "$APP/Contents/Resources/node"

echo "4/7 Adding the AI engine (llama.cpp $LLAMA_BUILD)"
if [ ! -f "$LLAMA_TGZ" ]; then
  mkdir -p "$ROOT/.engine-cache"
  curl -fsSL -o "$LLAMA_TGZ.part" "$LLAMA_URL"
  mv "$LLAMA_TGZ.part" "$LLAMA_TGZ"
fi
if [ "$(sum "$LLAMA_TGZ")" != "${!LLAMA_SUM_VAR}" ]; then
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
# With the owner's certificate, Apple's check also asks for the "hardened runtime" and a time stamp.
sign() {
  if [ "$SIGN" = - ]; then
    codesign --force --sign - "$1"
  else
    codesign --force --sign "$SIGN" --options runtime --timestamp ${2:+--entitlements "$2"} "$1"
  fi
}
# Sends a file to Apple and waits for the answer.
notarise() {
  xcrun notarytool submit "$1" --keychain-profile "$SAM_NOTARY_PROFILE" --wait
}
sign "$APP/Contents/Resources/node" packaging/mac/node.entitlements
sign "$APP/Contents/Resources/SamSpeech"
for f in "$APP"/Contents/Resources/ai/*.dylib "$APP"/Contents/Resources/ai/llama-server; do
  [ -L "$f" ] || sign "$f"
done
for f in "$APP"/Contents/Resources/app/node_modules/better-sqlite3/prebuilds/darwin-*.node; do
  sign "$f"
done
sign "$APP" packaging/mac/SAM.entitlements
codesign --verify --strict "$APP"
if [ -n "${SAM_NOTARY_PROFILE:-}" ]; then
  ditto -c -k --keepParent "$APP" "$OUT/check.zip"
  notarise "$OUT/check.zip"
  rm "$OUT/check.zip"
  xcrun stapler staple "$APP"
fi
STAGE="$OUT/dmg"
mkdir -p "$STAGE"
cp -R "$APP" "$STAGE/"
cp "packaging/mac/Open me first.txt" "packaging/mac/Open me first.html" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
hdiutil create -quiet -volname SAM -srcfolder "$STAGE" -ov -format UDZO "$OUT/SAM.dmg"
rm -rf "$STAGE"
if [ "$SIGN" != - ]; then codesign --force --sign "$SIGN" --timestamp "$OUT/SAM.dmg"; fi
if [ -n "${SAM_NOTARY_PROFILE:-}" ]; then
  notarise "$OUT/SAM.dmg"
  xcrun stapler staple "$OUT/SAM.dmg"
fi
echo "Done: $APP and $OUT/SAM.dmg ($(du -sh "$OUT/SAM.dmg" | cut -f1)), SAM $VERSION for $ARCH"
