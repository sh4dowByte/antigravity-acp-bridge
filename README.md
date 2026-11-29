# Antigravity ACP Bridge & OpenAI Router

Proyek penghubung resmi antara **Google Antigravity (`agy acp`)** dengan **OpenChamber / OpenCode**.

Proyek ini menjalankan server **Agent Client Protocol (ACP)** resmi dari Google di background secara *persistent* (24/7), menghilangkan jeda login (*cold-start*), dan mengekspos API standar **OpenAI-compatible** di `http://127.0.0.1:4141/v1` sehingga model-model Antigravity dapat langsung dipilih dari dropdown UI OpenChamber atau terminal.

---

## Fitur Utama

- **Zero Cold-Start:** Proses `agy acp` tetap hidup di RAM (*warm*), respons mulai dalam 1–2 detik tanpa cek login berulang.
- **Official Google Auth:** 100% menggunakan kuota dan autentikasi akun Google Pro Anda sendiri (tanpa token OpenRouter/pihak ketiga).
- **10 Model Siap Pakai:**
  - `antigravity/gemini-4-hydrogen-high`
  - `antigravity/gemini-4-hydrogen-xhigh`
  - `antigravity/gemini-4-hydrogen-medium`
  - `antigravity/gemini-4-hydrogen-low`
  - `antigravity/gemini-3.8-flash-high`
  - `antigravity/gemini-3.8-flash-medium`
  - `antigravity/gemini-3.8-flash-low`
  - `antigravity/claude-sonnet-4-6` *(Thinking)*
  - `antigravity/claude-opus-4-6-thinking` *(Thinking)*
  - `antigravity/gpt-oss-120b-medium`
- **Native OpenChamber Integration:** Terdaftar sebagai provider resmi di `opencode.jsonc`.
- **Fast CLI Tool (`agy-fast`):** Menjalankan prompt secepat kilat dari terminal biasa dengan streaming output.
- **Multi-Turn Context & File Awareness:** Mengingat riwayat percakapan per folder proyek dan otomatis mengakses file lokal.
- **Zero External Dependencies:** Dibangun murni menggunakan pustaka bawaan Node.js (sangat ringan, stabil, dan hemat RAM).

---

## Persyaratan di Mesin Target

1. **Linux** (Ubuntu/Debian didukung penuh dengan systemd).
2. **Node.js v18+** (`node -v`).
3. **Antigravity CLI (`agy`)** sudah terpasang dan sudah login:
   ```bash
   # Cek apakah agy sudah login
   agy models
   ```

---

## Cara Pasang di Berbagai Sistem Operasi

### 🐧 1. Linux (Ubuntu / Debian / Arch / Fedora)
```bash
git clone <URL_REPO_ANDA> /root/antigravity-acp-bridge
cd /root/antigravity-acp-bridge
chmod +x install.sh
sudo ./install.sh
```
*Menggunakan **systemd service** (`systemctl status agy-acp-bridge`).*

---

### 🍎 2. macOS (Apple Silicon M1/M2/M3/M4 & Intel)
Buka Terminal di Mac Anda:
```bash
git clone <URL_REPO_ANDA> ~/.antigravity-acp-bridge-repo
cd ~/.antigravity-acp-bridge-repo
chmod +x install-mac.sh
./install-mac.sh
```
*Menggunakan **macOS LaunchAgent** bawaan (`~/Library/LaunchAgents/com.antigravity.acp-bridge.plist`), otomatis aktif setiap kali login.*

---

### 🪟 3. Windows (Windows 10 / 11)
Buka **PowerShell** (Run as Administrator jika perlu):
```powershell
git clone <URL_REPO_ANDA> "$env:USERPROFILE\antigravity-acp-bridge"
cd "$env:USERPROFILE\antigravity-acp-bridge"
Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned
.\install-windows.ps1
```
*Menggunakan **VBScript Background Launcher** yang otomatis didaftarkan ke Windows Startup folder, sehingga berjalan tanpa membuka jendela CMD hitam.*

---

### 🐧 4. Windows via WSL2 (Alternatif Terbaik di Windows)
Jika Anda menggunakan WSL2 (Ubuntu di Windows), jalankan cara **Linux** di dalam terminal WSL2 Anda:
```bash
./install.sh
```

---

## Cara Penggunaan

### 1. Dari Web UI OpenChamber
Buka OpenChamber di browser, buka menu pemilih model di pojok chat. Model **Antigravity** (seperti `Gemini 4 Hydrogen (High)` atau `Claude Sonnet 4.6 (Thinking)`) akan langsung muncul dan siap digunakan.

### 2. Dari Terminal Console (`agy-fast`)
```bash
# Tanya langsung (default: Gemini 4 Hydrogen)
agy-fast "Jelaskan konsep arsitektur microservices"

# Memilih model tertentu
agy-fast --model gemini-3.8-flash "Buatkan skrip bash backup PostgreSQL"
agy-fast --model claude-sonnet-4-6 "Analisis bug concurrency di kode ini"

# Mulai sesi percakapan baru (reset konteks lama)
agy-fast --new "Mulai topik baru dari awal"
```

### 3. Dari cURL / REST API
```bash
# Cek model yang tersedia
curl http://127.0.0.1:4141/v1/models

# Chat completions (OpenAI standard)
curl -X POST http://127.0.0.1:4141/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-3.8-flash-high",
    "messages": [{"role": "user", "content": "Halo Antigravity"}]
  }'
```

---

## Manajemen Service

```bash
# Cek status daemon
systemctl status agy-acp-bridge

# Restart daemon
systemctl restart agy-acp-bridge

# Lihat log realtime
journalctl -u agy-acp-bridge -f
```

---

## Uninstall

Jika ingin menghapus bersih dari mesin:
```bash
sudo ./uninstall.sh
```
