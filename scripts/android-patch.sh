#!/bin/bash
# Run after `tauri android init` (in apps/desktop): adjusts the generated
# Android project, which isn't kept in git (src-tauri/gen/).
set -euo pipefail
gradle=src-tauri/gen/android/app/build.gradle.kts

# Allow plain http, so a phone can sync with a server on the home network
# (http://192.168.x.x:8080). Android blocks it in release builds by default.
grep -q 'manifestPlaceholders\["usesCleartextTraffic"\] = "false"' "$gradle"
sed -i 's/manifestPlaceholders\["usesCleartextTraffic"\] = "false"/manifestPlaceholders["usesCleartextTraffic"] = "true"/' "$gradle"
! grep -q 'usesCleartextTraffic"\] = "false"' "$gradle"
echo "android-patch: http allowed for sync on the local network"

# The "Nearby devices" (local network) permission and the bridge the app
# uses to ask for it (scripts/android/patch_local_network.py).
python3 ../../scripts/android/patch_local_network.py

# Share → AppReader from other apps saves the link to Read later
# (scripts/android/patch_share.py).
python3 ../../scripts/android/patch_share.py

# `--e2e` (CI tests only): mark release builds debuggable, so the tests can
# read the app's files (adb run-as) and inspect its web view. Release
# settings otherwise stay as people get them.
if [ "${1:-}" = "--e2e" ]; then
  grep -q 'getByName("release") {' "$gradle"
  sed -i '/getByName("release") {/a\            isDebuggable = true' "$gradle"
  grep -q 'isDebuggable = true' "$gradle"
  echo "android-patch: release build marked debuggable (tests only)"
fi
