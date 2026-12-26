# Making a new SAM, and getting it onto other Macs

Nothing here publishes anything. Every script only makes files on this Mac.

## The usual way (free)

1. **Once:** `npm run release:key`. It makes the key that proves an update is yours and keeps it in
   `~/.sam-release/update-key.pem` (or where `SAM_UPDATE_KEY` says, never inside this folder).
   **Keep a copy** of that file away from this Mac. Without it, no SAM out there can be updated any
   more; whoever has it can make updates that every SAM trusts. The file `packaging/update-key.pub`
   is its public half: commit that one.
2. Write what is new in `packaging/whats-new.txt`, one plain sentence on each line.
3. `npm run release:mac`. In `dist-mac/` you get:
   - `SAM.dmg`, for someone who does not have SAM yet;
   - `SAM-2026.12.24-arm64.zip` and `SAM-arm64.json`, for someone who does.

`npm run package:mac` still makes only the app and the DMG.

The version is the day it was made; the build number is the minute. A SAM made before step 1 has no
public half inside, so it can't check updates: replace it by hand once, with the DMG.

## How an installed SAM takes a new one

Under **Settings > Updates** the owner chooses the zip and the .json together. SAM checks the
signature, that it is newer, the kind of Mac, macOS, the size and the SHA-256. After **Install now**
it makes a backup, unpacks the new app into the folder `.SAM update` beside itself, checks its code
signature, name and version, and closes. A small helper swaps the app and opens it. If the new one
does not say within three minutes that it has started, the old one comes back. The helper never
touches the business's data.

If a new SAM had already changed the data before it failed, the old one leaves that data alone and
shows a page. A person can go on there with the backup that was made just before the update.

SAM writes the update itself after checking your signature, so macOS does not ask "Open Anyway"
again. It may ask again for permissions such as the microphone or a drive, because an app without
Apple's certificate counts as a different app after every change.

## Automatic updates

They are off: no address is built in. When you have a place on the internet for the two files (they
must be side by side, on https), package with its address:

    SAM_UPDATE_URL=https://your.address/SAM-arm64.json npm run release:mac

From then on, that SAM asks for this file once a day and sends nothing about the business. Put a new
zip there first, and the .json last. For Intel Macs use the address of `SAM-x86_64.json`.
Whoever runs that place can see, as with any website, the internet address of who asks.

## The first time on another Mac

Without Apple's check, macOS stops SAM the first time. The person tries to open it, then goes to
**System Settings > Privacy & Security**, scrolls down and clicks **Open Anyway**
([Apple's own page](https://support.apple.com/en-us/102445)). The DMG holds these steps as
"Open me first", as text and as a page. SAM also says so on its first screen when it still runs from
the disk image, or from the hidden folder macOS uses for apps that were not moved.

### With Apple's certificate (paid)

This removes that step. It needs a membership of the Apple Developer Program, which costs money each
year; look up today's price at Apple. You sign up yourself. Then:

1. Make a "Developer ID Application" certificate and put it in your Keychain.
2. Save a profile for Apple's check: `xcrun notarytool store-credentials sam` and answer its questions.
3. Package with both names:

       SAM_SIGN_NAME="Developer ID Application: Your Name (TEAMID)" SAM_NOTARY_PROFILE=sam npm run release:mac

The script signs everything with the hardened runtime and a time stamp, sends the app and the DMG to
Apple, waits, and attaches Apple's answer. **Not tried yet**, as there is no certificate. The first
time, check that SAM opens, the AI answers and recording works: the permissions the app asks for are
in `packaging/mac/*.entitlements`.

## Intel Macs

    SAM_ARCH=x86_64 npm run package:mac
    npm run release:mac:intel

The first makes `dist-mac-intel/SAM.app` and `SAM.dmg` on a Mac with an Apple chip; the second makes
the zip and the .json next to them. The script downloads nothing for this. It stops and says which
file is missing, where to get it and where to put it, and checks each against its fingerprint:

| File                                | From                             |
| ----------------------------------- | -------------------------------- |
| `node-v22.23.1-darwin-x64.tar.gz`   | nodejs.org                       |
| `llama-b13023-bin-macos-x64.tar.gz` | the llama.cpp releases on GitHub |

The database part for Intel is already in `node_modules`.

**Not tested: no Intel Mac has run SAM yet.** Before giving it to anyone, open it on one and check
that it starts, that the data is still there after a restart, that the AI answers (an Intel Mac may
be much slower) and that the helper programs for recordings work or say plainly that they can't.

## To check in the first real update

Tests use pretend apps in scratch folders. With a real SAM.app in Applications, look at: SAM closes
by itself; the new one opens; macOS allows the swap (if it asks whether SAM may manage other apps,
that is this step); the Keychain still gives the key to the data; and "Open Anyway" does not return.
