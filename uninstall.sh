#!/usr/bin/env bash

set -e

RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
NC='\033[0m'

echo -e "${BLUE}Menghapus Antigravity ACP Bridge...${NC}"

if [ "$(id -u)" -ne 0 ]; then
  echo -e "${RED}[ERROR] Script ini harus dijalankan sebagai root (sudo).${NC}"
  exit 1
fi

systemctl stop agy-acp-bridge 2>/dev/null || true
systemctl disable agy-acp-bridge 2>/dev/null || true
rm -f /etc/systemd/system/agy-acp-bridge.service
systemctl daemon-reload

rm -rf /opt/agy-acp-bridge
rm -f /usr/local/bin/agy-fast

echo -e "${GREEN}Antigravity ACP Bridge berhasil dihapus dari sistem.${NC}"
echo -e "Catatan: Jangan lupa menghapus blok provider 'antigravity' dari ~/.config/opencode/opencode.jsonc jika sudah tidak digunakan."
