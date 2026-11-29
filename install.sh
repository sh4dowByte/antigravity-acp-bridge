#!/usr/bin/env bash

set -e

GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

echo -e "${BLUE}=====================================================${NC}"
echo -e "${BLUE}   Antigravity ACP Bridge & OpenAPI Router Installer ${NC}"
echo -e "${BLUE}=====================================================${NC}"

# 1. Check Root
if [ "$(id -u)" -ne 0 ]; then
  echo -e "${RED}[ERROR] Script ini harus dijalankan sebagai root (sudo).${NC}"
  exit 1
fi

# 2. Check Node.js
if ! command -v node >/dev/null 2>&1; then
  echo -e "${RED}[ERROR] Node.js tidak ditemukan. Silakan pasang Node.js v18+ terlebih dahulu.${NC}"
  exit 1
fi
NODE_VERSION=$(node -v)
echo -e "${GREEN}[OK] Node.js terdeteksi: ${NODE_VERSION}${NC}"

# 3. Check agy binary
AGY_PATH=$(which agy 2>/dev/null || true)
if [ -z "$AGY_PATH" ] && [ -f "/root/.local/bin/agy" ]; then
  AGY_PATH="/root/.local/bin/agy"
fi

if [ -z "$AGY_PATH" ]; then
  echo -e "${YELLOW}[WARNING] Binary 'agy' belum ditemukan di PATH atau /root/.local/bin/agy.${NC}"
  echo -e "${YELLOW}Pastikan Antigravity CLI terpasang dan sudah login sebelum menjalankan service.${NC}"
else
  echo -e "${GREEN}[OK] Binary agy terdeteksi di: ${AGY_PATH}${NC}"
fi

# 4. Link files to /opt/agy-acp-bridge (symlink for instant sync)
INSTALL_DIR="/opt/agy-acp-bridge"
echo -e "${BLUE}[INFO] Memasang symlink file ke ${INSTALL_DIR}...${NC}"
mkdir -p "$INSTALL_DIR"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ln -sf "$SCRIPT_DIR/server.js" "$INSTALL_DIR/server.js"
ln -sfn "$SCRIPT_DIR/lib" "$INSTALL_DIR/lib"
ln -sf "$SCRIPT_DIR/mcp-server.js" "$INSTALL_DIR/mcp-server.js" 2>/dev/null || true
cp "$SCRIPT_DIR/package.json" "$INSTALL_DIR/package.json" 2>/dev/null || true
chmod +x "$SCRIPT_DIR/server.js" "$INSTALL_DIR/server.js"

# 5. Install agy-fast CLI (symlink for instant sync)
echo -e "${BLUE}[INFO] Memasang symlink CLI agy-fast ke /usr/local/bin/agy-fast...${NC}"
ln -sf "$SCRIPT_DIR/bin/agy-fast" /usr/local/bin/agy-fast
chmod +x "$SCRIPT_DIR/bin/agy-fast" /usr/local/bin/agy-fast

# 6. Install Systemd Service
echo -e "${BLUE}[INFO] Mendaftarkan systemd service agy-acp-bridge...${NC}"
cat << 'EOF' > /etc/systemd/system/agy-acp-bridge.service
[Unit]
Description=Antigravity ACP Persistent Bridge Daemon & OpenAI Router
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/agy-acp-bridge
ExecStart=/usr/bin/node /opt/agy-acp-bridge/server.js
Restart=always
RestartSec=3
Environment=PATH=/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=HOME=/root
Environment=ACP_BRIDGE_PORT=4141
Environment=ACP_BRIDGE_HOST=127.0.0.1

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable agy-acp-bridge
systemctl restart agy-acp-bridge

sleep 2
if systemctl is-active --quiet agy-acp-bridge; then
  echo -e "${GREEN}[OK] Service agy-acp-bridge aktif dan berjalan!${NC}"
else
  echo -e "${YELLOW}[WARNING] Service agy-acp-bridge gagal start otomatis. Periksa: systemctl status agy-acp-bridge${NC}"
fi

# 7. Check & Patch OpenCode config if present
OPENCODE_CONFIG=""
if [ -f "/root/.config/opencode/opencode.jsonc" ]; then
  OPENCODE_CONFIG="/root/.config/opencode/opencode.jsonc"
elif [ -f "/root/.config/opencode/opencode.json" ]; then
  OPENCODE_CONFIG="/root/.config/opencode/opencode.json"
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
      } else {
        console.log("Silakan tambahkan provider secara manual sesuai opencode-config-sample.jsonc.");
      }
    ' "$OPENCODE_CONFIG"
  fi

  if command -v opencode >/dev/null 2>&1; then
    opencode reload >/dev/null 2>&1 || true
    echo -e "${GREEN}[OK] Konfigurasi OpenCode berhasil dimuat ulang (opencode reload).${NC}"
  fi
fi

# 8. Test Endpoint
echo -e "${BLUE}[INFO] Menguji endpoint http://127.0.0.1:4141/health...${NC}"
sleep 1
HEALTH=$(curl -s http://127.0.0.1:4141/health 2>/dev/null || true)
if [[ "$HEALTH" =~ "ready" ]]; then
  echo -e "${GREEN}[SUCCESS] Bridge siap digunakan! Status: ready${NC}"
else
  echo -e "${YELLOW}[NOTE] Daemon sedang inisialisasi sesi Google ACP...${NC}"
fi

echo -e "\n${GREEN}=====================================================${NC}"
echo -e "${GREEN}   Pemasangan Selesai!                               ${NC}"
echo -e "${GREEN}=====================================================${NC}"
echo -e "1. Uji terminal cepat : agy-fast \"Katakan halo\""
echo -e "2. Uji OpenAI endpoint : curl http://127.0.0.1:4141/v1/models"
echo -e "3. Status Service     : systemctl status agy-acp-bridge"
echo -e "4. Buka OpenChamber   : Model Antigravity sudah siap dipilih di dropdown!"
echo -e "=====================================================\n"
