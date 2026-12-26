/**
 * The program that swaps the app while SAM is closed. It moves the old app aside, puts the new one
 * in its place and opens it. Unless the new SAM says it has started, the old one is put back.
 * It knows only the app and SAM's update folder beside it, never the business's data.
 *
 * Arguments: the app, the update folder, the new build, the program that opens an app, seconds to
 * wait for SAM to close, seconds to wait for the new one to answer, then the programs to wait for.
 */
export const UPDATE_HELPER = `#!/bin/bash
set -u
app="$1"; folder="$2"; build="$3"; opener="$4"; closing="$5"; starting="$6"; shift 6
new="$folder/new/SAM.app"; old="$folder/old.app"
say() { printf '%s' "$1" >"$folder/result"; }

for pid in "$@"; do
  end=$((SECONDS + closing))
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$SECONDS" -ge "$end" ]; then say still-open; exit 1; fi
    sleep 0.2
  done
done

rm -rf "$old"
if ! mv "$app" "$old"; then say not-moved; "$opener" "$app"; exit 1; fi
if ! mv "$new" "$app"; then mv "$old" "$app"; say not-moved; "$opener" "$app"; exit 1; fi
"$opener" "$app"

end=$((SECONDS + starting))
while [ "$(cat "$folder/answered" 2>/dev/null)" != "$build" ]; do
  if [ "$SECONDS" -ge "$end" ]; then
    # Only programs from inside the new app, found by their full address.
    for signal in TERM KILL; do
      ps -axo pid=,comm= | while read -r pid program; do
        case "$program" in "$app"/*) kill -s "$signal" "$pid" 2>/dev/null ;; esac
      done
      sleep 2
    done
    rm -rf "$folder/new"
    mkdir -p "$folder/new"
    [ -e "$app" ] && mv "$app" "$new"
    [ -e "$app" ] || mv "$old" "$app"
    say put-back
    "$opener" "$app"
    rm -rf "$folder/new"
    exit 1
  fi
  sleep 0.2
done
say installed
rm -rf "$old" "$folder/new" "$folder/update.zip" "$folder/update.json"
`;
