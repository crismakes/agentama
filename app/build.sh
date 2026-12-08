#!/bin/bash
# Builds build/agentama.app (menu bar only, ad-hoc signed).
# The app starts the hub with AGENTAMA_HUB_COMMAND if set, else this checkout's dist/cli/index.js
# (so a local build works without `npm link`). Installed elsewhere, it falls back to `agentama serve`.
set -euo pipefail
cd "$(dirname "$0")"
REPO="$(cd .. && pwd)"
swift build -c release
APP=build/agentama.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp .build/release/Agentama "$APP/Contents/MacOS/agentama"
HUB_CMD="${AGENTAMA_HUB_COMMAND:-node '$REPO/dist/cli/index.js' serve --no-notify}"
HUB_CMD_XML=$(printf '%s' "$HUB_CMD" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.agentama.app</string>
  <key>CFBundleName</key><string>agentama</string>
  <key>CFBundleDisplayName</key><string>agentama</string>
  <key>CFBundleExecutable</key><string>agentama</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.2.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>AgentamaHubCommand</key><string>$HUB_CMD_XML</string>
</dict>
</plist>
PLIST
codesign --force --sign - "$APP" >/dev/null
echo "Built $(pwd)/$APP"
