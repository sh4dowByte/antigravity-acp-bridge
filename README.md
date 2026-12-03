# Antigravity ACP Bridge & OpenAI Router

A high-performance, persistent bridge and OpenAI-compatible router for the official **Google Antigravity Agent Client Protocol (`agy acp`)**.

This bridge keeps the official Google Antigravity agent process warm in memory 24/7, completely eliminating cold-start and re-authentication delays. It exposes a local OpenAI-compatible API endpoint at `http://127.0.0.1:4141/v1`, allowing Antigravity models to be selected natively in **OpenChamber**, **OpenCode**, or any OpenAI-compatible IDE and client.

---

## Key Features

- **Zero Cold-Start:** Keeps the official `agy acp` process warm in memory; prompt responses begin streaming in 1–2 seconds without repeating Google login handshakes.
- **Official Google AI Auth:** Directly uses your personal Google AI Pro / Antigravity subscription credentials (`agy`); no third-party proxies, API tokens, or token-reselling services required.
- **10 Ready-to-Use Models:**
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
- **Native OpenChamber / OpenCode Integration:** Registered as a first-class provider in `opencode.jsonc`, selectable directly from the model picker dropdown and available for sub-agents.
- **Fast CLI Interface (`agy-fast`):** Send prompts and stream responses directly from your terminal console.
- **Multi-Turn Context & File Awareness:** Retains conversation context per project directory while automatically accessing your local project workspace.
- **Zero External Dependencies:** Built with pure Node.js standard libraries—extremely lightweight, stable, and low RAM footprint.
- **Cross-Platform:** Out-of-the-box support for Linux (systemd), macOS (launchd), and Windows (PowerShell/Startup).

---

## Prerequisites

1. **Operating System:** Linux, macOS, or Windows (10/11).
2. **Node.js:** v18+ installed (`node -v`).
3. **Antigravity CLI (`agy`):** Installed and authenticated on your machine:
   ```bash
   agy models
   ```

---

## Installation Guide

### 🐧 1. Linux (Ubuntu / Debian / Arch / Fedora)
Open your terminal and run:
```bash
git clone <YOUR_REPO_URL> /root/antigravity-acp-bridge
cd /root/antigravity-acp-bridge
chmod +x install.sh
sudo ./install.sh
```
*Manages the background daemon via **systemd service** (`systemctl status agy-acp-bridge`).*

---

### 🍎 2. macOS (Apple Silicon M1/M2/M3/M4 & Intel)
Open Terminal on your Mac and run:
```bash
git clone <YOUR_REPO_URL> ~/.antigravity-acp-bridge-repo
cd ~/.antigravity-acp-bridge-repo
chmod +x install-mac.sh
./install-mac.sh
```
*Manages the background daemon via native **macOS LaunchAgent** (`~/Library/LaunchAgents/com.antigravity.acp-bridge.plist`), automatically launched on login.*

---

### 🪟 3. Windows (Windows 10 / 11)
Open **PowerShell** (Run as Administrator if needed):
```powershell
git clone <YOUR_REPO_URL> "$env:USERPROFILE\antigravity-acp-bridge"
cd "$env:USERPROFILE\antigravity-acp-bridge"
Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned
.\install-windows.ps1
```
*Uses a **silent background VBScript launcher** registered in the Windows Startup folder (`shell:startup`), running quietly in the background without opening a command prompt window.*

---

### 🐧 4. Windows via WSL2 (Recommended on Windows)
If your OpenChamber or development environment runs inside WSL2 (Ubuntu on Windows), run the **Linux** installer inside your WSL2 terminal:
```bash
./install.sh
```

---

## Usage

### 1. From OpenChamber Web UI
1. Open your OpenChamber web interface.
2. Click the model selector dropdown in the chat header.
3. Choose any **Antigravity** model (e.g., `Gemini 4 Hydrogen (High)` or `Claude Sonnet 4.6 (Thinking)`).
4. Start chatting or dispatch sub-agents natively.

### 2. From Terminal Console (`agy-fast`)
```bash
# Ask directly using default model (Gemini 4 Hydrogen)
agy-fast "Explain how Redis cache invalidation works"

# Select a specific model
agy-fast --model gemini-3.8-flash "Write a PostgreSQL backup script"
agy-fast --model claude-sonnet-4-6 "Analyze concurrency bottlenecks in this code"

# Start a fresh conversation (reset context)
agy-fast --new "Start a new discussion topic from scratch"
```

### 3. From cURL / OpenAI API Standard
```bash
# Check available models
curl http://127.0.0.1:4141/v1/models

# Chat completions request
curl -X POST http://127.0.0.1:4141/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "X-Conversation-Id: my-chat-123" \
  -d '{
    "model": "gemini-3.8-flash-high",
    "messages": [
      {"role": "user", "content": "Hello Antigravity!"}
    ]
  }'
```

### Kelola akun Antigravity dari extension

Di panel **Antigravity Quota**, klik **Tambah akun**, masukkan nama profil, lalu buat profil. Extension menampilkan perintah login yang sesuai OS untuk dijalankan di terminal pada mesin bridge. Selesaikan login Google di sana, kembali ke panel, lalu klik **Saya sudah login**. Profil utama tetap memakai akun di home sistem; profil tambahan dikenali di:

```text
Linux:   ~/.agy-profiles/<nama-profil>/.gemini/antigravity-cli/antigravity-oauth-token
macOS:   ~/Library/Application Support/agy-profiles/<nama-profil>/.gemini/antigravity-cli/antigravity-oauth-token
Windows: %LOCALAPPDATA%\agy-profiles\<nama-profil>\.gemini\antigravity-cli\antigravity-oauth-token
```

Setiap profil memerlukan token Antigravity yang valid. `agy` tidak menyediakan API login akun untuk extension, jadi autentikasi tetap dilakukan oleh Anda di terminal. Extension tidak menampilkan atau menyalin token. Pada macOS/Windows, isolasi profil bergantung pada apakah versi `agy` menyimpan kredensial di file HOME profil; kredensial yang disimpan global di Keychain/Credential Manager mungkin tidak dapat dipisahkan hanya dengan mengganti direktori. Setelah akun terdeteksi, pilih akun di panel dan tekan **Ganti akun**. Bridge akan me-restart ACP; percakapan yang sedang berjalan akan terputus.

For `/v1/chat/completions`, send the same `X-Conversation-Id` (or
`X-Session-Id`) on every turn in a conversation to reuse its ACP session.
The bridge compares the incoming message history with the last committed
history: only appended messages are sent to the existing session. An edit,
revert, branch, retry, model change, working-directory change, or tool-schema
change starts a clean ACP session and replays the supplied history. Requests
without a conversation ID remain stateless. Sessions expire using
`ACP_SESSION_TTL_MS` (default 2 hours) and share the `ACP_MAX_SESSIONS` limit.

---

## Service Management

### Linux
```bash
systemctl status agy-acp-bridge   # Check status
systemctl restart agy-acp-bridge  # Restart service
journalctl -u agy-acp-bridge -f   # View real-time logs
```

### macOS
```bash
launchctl list | grep antigravity                        # Check status
launchctl unload ~/Library/LaunchAgents/com.antigravity.acp-bridge.plist  # Stop
launchctl load -w ~/Library/LaunchAgents/com.antigravity.acp-bridge.plist # Start
tail -f /tmp/agy-acp-bridge.err                          # View logs
```

### Windows
- The bridge runs automatically at startup via Windows Startup folder.
- To check or stop: Open **Task Manager** $\rightarrow$ Look for `node.exe` under background processes.

---

## Uninstallation

### Linux / macOS
```bash
sudo ./uninstall.sh
```

### Windows
Delete `$env:USERPROFILE\.antigravity-acp-bridge` and remove the shortcut from `shell:startup`.

---

## License

MIT License. Designed for personal interactive development.
