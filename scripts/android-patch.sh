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
