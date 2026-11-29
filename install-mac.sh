#!/usr/bin/env bash

set -e

GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

echo -e "${BLUE}=====================================================${NC}"
echo -e "${BLUE}   Antigravity ACP Bridge Installer for macOS        ${NC}"
echo -e "${BLUE}=====================================================${NC}"

# 1. Check Node.js
if ! command -v node >/dev/null 2>&1; then
  echo -e "${RED}[ERROR] Node.js tidak ditemukan. Silakan pasang Node.js (misal: brew install node).${NC}"
  exit 1
fi
NODE_PATH=$(which node)
echo -e "${GREEN}[OK] Node.js terdeteksi di: ${NODE_PATH}${NC}"

# 2. Check agy binary
AGY_PATH=$(which agy 2>/dev/null || true)
if [ -z "$AGY_PATH" ]; then
  echo -e "${YELLOW}[WARNING] Binary 'agy' belum terdeteksi di PATH.${NC}"
  echo -e "${YELLOW}Pastikan Antigravity CLI terpasang dan sudah login ('agy models').${NC}"
else
  echo -e "${GREEN}[OK] Binary agy terdeteksi di: ${AGY_PATH}${NC}"
fi

# 3. Setup Install Directory
USER_HOME="$HOME"
INSTALL_DIR="$USER_HOME/.antigravity-acp-bridge"
echo -e "${BLUE}[INFO] Memasang file ke ${INSTALL_DIR}...${NC}"
mkdir -p "$INSTALL_DIR"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cp "$SCRIPT_DIR/server.js" "$INSTALL_DIR/server.js"
cp -r "$SCRIPT_DIR/lib" "$INSTALL_DIR/lib" 2>/dev/null || true
cp "$SCRIPT_DIR/package.json" "$INSTALL_DIR/package.json" 2>/dev/null || true
chmod +x "$INSTALL_DIR/server.js"

# 4. Install CLI agy-fast
BIN_DIR="/usr/local/bin"
if [ ! -w "$BIN_DIR" ]; then
  BIN_DIR="$USER_HOME/.local/bin"
  mkdir -p "$BIN_DIR"
fi
echo -e "${BLUE}[INFO] Memasang CLI agy-fast ke ${BIN_DIR}/agy-fast...${NC}"
cp "$SCRIPT_DIR/bin/agy-fast" "${BIN_DIR}/agy-fast"
chmod +x "${BIN_DIR}/agy-fast"

# 5. Setup macOS LaunchAgent
PLIST_DIR="$USER_HOME/Library/LaunchAgents"
mkdir -p "$PLIST_DIR"
PLIST_FILE="$PLIST_DIR/com.antigravity.acp-bridge.plist"

echo -e "${BLUE}[INFO] Mendaftarkan LaunchAgent ke ${PLIST_FILE}...${NC}"
cat << EOF > "$PLIST_FILE"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.antigravity.acp-bridge</string>
    <key>ProgramArguments</key>
    <array>
        <string>${NODE_PATH}</string>
        <string>${INSTALL_DIR}/server.js</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardErrorPath</key>
    <string>/tmp/agy-acp-bridge.err</string>
    <key>StandardOutPath</key>
    <string>/tmp/agy-acp-bridge.out</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:${USER_HOME}/.local/bin</string>
        <key>HOME</key>
        <string>${USER_HOME}</string>
        <key>ACP_BRIDGE_PORT</key>
        <string>4141</string>
        <key>ACP_BRIDGE_HOST</key>
        <string>127.0.0.1</string>
    </dict>
</dict>
</plist>
EOF

launchctl unload "$PLIST_FILE" 2>/dev/null || true
launchctl load -w "$PLIST_FILE"
echo -e "${GREEN}[OK] LaunchAgent berhasil diaktifkan.${NC}"

# 6. Check & Patch OpenCode config
OPENCODE_CONFIG=""
if [ -f "$USER_HOME/.config/opencode/opencode.jsonc" ]; then
  OPENCODE_CONFIG="$USER_HOME/.config/opencode/opencode.jsonc"
elif [ -f "$USER_HOME/.config/opencode/opencode.json" ]; then
  OPENCODE_CONFIG="$USER_HOME/.config/opencode/opencode.json"
fi

if [ -n "$OPENCODE_CONFIG" ]; then
  if grep -q "antigravity" "$OPENCODE_CONFIG"; then
    echo -e "${GREEN}[OK] Provider Antigravity sudah terdaftar di ${OPENCODE_CONFIG}.${NC}"
  else
    echo -e "${BLUE}[INFO] Menambahkan provider Antigravity ke ${OPENCODE_CONFIG}...${NC}"
    node -e '
      const fs = require("fs");
      const file = process.argv[1];
      let content = fs.readFileSync(file, "utf8");
      const providerSnippet = `    "antigravity": {
      "name": "Antigravity (Official ACP)",
      "package": "aisdk:@ai-sdk/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:4141/v1"
      },
      "models": {
        "gemini-4-hydrogen-high": { "modelID": "gemini-4-hydrogen-high", "name": "Gemini 4 Hydrogen (High)", "limit": { "context": 1048576, "output": 65536 } },
        "gemini-4-hydrogen-medium": { "modelID": "gemini-4-hydrogen-medium", "name": "Gemini 4 Hydrogen (Medium)", "limit": { "context": 1048576, "output": 65536 } },
        "gemini-3.8-flash-high": { "modelID": "gemini-3.8-flash-high", "name": "Gemini 3.8 Flash (High)", "limit": { "context": 1048576, "output": 65536 } },
        "gemini-3.8-flash-medium": { "modelID": "gemini-3.8-flash-medium", "name": "Gemini 3.8 Flash (Medium)", "limit": { "context": 1048576, "output": 65536 } },
        "claude-sonnet-4-6": { "modelID": "claude-sonnet-4-6", "name": "Claude Sonnet 4.6 (Thinking)", "limit": { "context": 200000, "output": 65536 } },
        "claude-opus-4-6-thinking": { "modelID": "claude-opus-4-6-thinking", "name": "Claude Opus 4.6 (Thinking)", "limit": { "context": 200000, "output": 65536 } }
      }
    },
`;
      if (content.includes("\"providers\": {")) {
        content = content.replace("\"providers\": {", "\"providers\": {\n" + providerSnippet);
        fs.writeFileSync(file, content, "utf8");
        console.log("Successfully injected Antigravity provider!");
      }
    ' "$OPENCODE_CONFIG"
  fi

  if command -v opencode >/dev/null 2>&1; then
    opencode reload >/dev/null 2>&1 || true
  fi
fi

# 7. Test Endpoint
sleep 2
HEALTH=$(curl -s http://127.0.0.1:4141/health 2>/dev/null || true)
if [[ "$HEALTH" =~ "ready" ]]; then
  echo -e "${GREEN}[SUCCESS] Bridge siap digunakan di macOS! Status: ready${NC}"
else
  echo -e "${YELLOW}[NOTE] Daemon sedang inisialisasi sesi Google ACP...${NC}"
fi

echo -e "\n${GREEN}=====================================================${NC}"
echo -e "${GREEN}   Pemasangan di macOS Selesai!                      ${NC}"
echo -e "${GREEN}=====================================================${NC}"
echo -e "1. Uji terminal : agy-fast \"Halo dari Mac\""
echo -e "2. Log daemon   : tail -f /tmp/agy-acp-bridge.err"
echo -e "3. OpenChamber  : Model Antigravity sudah siap dipilih di dropdown!"
echo -e "=====================================================\n"
