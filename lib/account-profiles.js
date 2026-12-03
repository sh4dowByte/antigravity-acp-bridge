'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_HOME = os.homedir();
const PROFILES_DIR = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(DEFAULT_HOME, 'AppData', 'Local'), 'agy-profiles')
  : process.platform === 'darwin'
    ? path.join(DEFAULT_HOME, 'Library', 'Application Support', 'agy-profiles')
    : path.join(DEFAULT_HOME, '.agy-profiles');
let activeProfile = 'default';
let switchPromise = null;

function tokenInfo(home) {
  const tokenPath = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  try {
    const data = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    let email = data.id_token_email || null;
    if (!email && data.token?.id_token) {
      try {
        const payload = JSON.parse(Buffer.from(data.token.id_token.split('.')[1], 'base64').toString('utf8'));
        email = payload.email || null;
      } catch {}
    }
    return { email, available: true };
  } catch {
    return { email: null, available: false };
  }
}

function listProfiles() {
  const profiles = [{ id: 'default', email: tokenInfo(DEFAULT_HOME).email, available: tokenInfo(DEFAULT_HOME).available }];
  try {
    for (const entry of fs.readdirSync(PROFILES_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-zA-Z0-9_-]{1,48}$/.test(entry.name)) continue;
      const home = path.join(PROFILES_DIR, entry.name);
      const info = tokenInfo(home);
      if (info.available) profiles.push({ id: entry.name, email: info.email, available: true });
    }
  } catch {}
  return profiles.map(p => ({ ...p, active: p.id === activeProfile }));
}

function getActiveProfile() {
  return activeProfile;
}

function getProfilesRoot() {
  return PROFILES_DIR;
}

function createProfile(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(id) || id === 'default') {
    throw new Error('Nama profil harus 1–48 karakter: huruf, angka, _ atau -.');
  }
  const home = path.join(PROFILES_DIR, id);
  const tokenPath = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  if (fs.existsSync(tokenPath)) {
    throw new Error('Profil dengan nama tersebut sudah terdaftar.');
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(PROFILES_DIR, 0o700); } catch {}
  try { fs.chmodSync(home, 0o700); } catch {}
  const escapedHome = home.replace(/'/g, "''");
  const shellHome = `'${home.replace(/'/g, "'\\''")}'`;
  const command = process.platform === 'win32'
    ? `$env:USERPROFILE='${escapedHome}'; $env:HOME='${escapedHome}'; agy`
    : process.platform === 'darwin'
      ? `HOME=${shellHome} agy`
      : `env -u DBUS_SESSION_BUS_ADDRESS -u XDG_RUNTIME_DIR HOME=${shellHome} agy`;
  return {
    id,
    home,
    command
  };
}

function getProfileHome(id) {
  return id === 'default' ? DEFAULT_HOME : path.join(PROFILES_DIR, id);
}

function switchProfile(id) {
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(id) || !listProfiles().some(p => p.id === id)) {
    return Promise.reject(new Error('Profil tidak ditemukan atau belum memiliki token Antigravity.'));
  }
  if (id === activeProfile) return Promise.resolve({ id, unchanged: true });
  if (switchPromise) return Promise.reject(new Error('Pergantian akun sedang berlangsung.'));
  switchPromise = Promise.resolve().then(async () => {
    const { restartAgyAcp } = require('./acp-client');
    activeProfile = id;
    await restartAgyAcp({ home: getProfileHome(id) });
    return { id, unchanged: false };
  }).finally(() => { switchPromise = null; });
  return switchPromise;
}

module.exports = { listProfiles, getActiveProfile, getProfilesRoot, getProfileHome, createProfile, switchProfile };
