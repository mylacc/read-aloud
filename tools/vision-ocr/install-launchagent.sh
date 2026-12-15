#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
BIN="$DIR/vision-ocr"
PLIST="$HOME/Library/LaunchAgents/com.read-aloud.vision-ocr.plist"
LOG_DIR="$HOME/Library/Logs"

echo "Building $BIN..."
swiftc -O "$DIR/vision-ocr.swift" -o "$BIN" -framework Vision -framework ImageIO -framework Foundation

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.read-aloud.vision-ocr</string>
  <key>ProgramArguments</key>
  <array>
    <string>$BIN</string>
    <string>--serve</string>
    <string>127.0.0.1:8098</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/read-aloud-vision-ocr.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/read-aloud-vision-ocr.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed and started com.read-aloud.vision-ocr on http://127.0.0.1:8098"
