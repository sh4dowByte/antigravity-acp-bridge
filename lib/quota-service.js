'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { log } = require('./config');
const { getProfileHome } = require('./account-profiles');

let cachedQuota = null;
let lastFetchTime = 0;
let inFlightPromise = null;
const CACHE_TTL_MS = 30 * 1000; // 30 seconds

let cachedAccountInfo = null;
let lastAccountFetch = 0;
const ACCOUNT_TTL_MS = 10 * 60 * 1000; // 10 minutes

function clearQuotaCache() {
  cachedQuota = null;
  lastFetchTime = 0;
  cachedAccountInfo = null;
  lastAccountFetch = 0;
}

/**
 * Format remaining reset time into human-friendly string
 */
function getRelativeReset(isoString) {
  if (!isoString) return '';
  try {
    const diffMs = new Date(isoString).getTime() - Date.now();
    if (diffMs <= 0) return 'segera refresh';
    const hours = Math.floor(diffMs / (1000 * 60 * 60));
    const mins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
    if (hours > 24) {
      const days = Math.floor(hours / 24);
      const remHours = hours % 24;
      return `${days} hari ${remHours} jam`;
    }
    if (hours > 0) {
      return `${hours} jam ${mins} menit`;
    }
    return `${mins} menit`;
  } catch {
    return isoString;
  }
}

/**
 * Read account email and subscription details dynamically from Antigravity OAuth tokens and loadCodeAssist API
 */
async function getAccountInfo() {
  const now = Date.now();
  if (cachedAccountInfo && (now - lastAccountFetch < ACCOUNT_TTL_MS)) {
    return cachedAccountInfo;
  }

  const info = {
    email: null,
    plan: 'Antigravity',
    tier_id: null,
    auth_method: null
  };

  try {
    const tokenPath = path.join(getProfileHome(require('./account-profiles').getActiveProfile()), '.gemini/antigravity-cli/antigravity-oauth-token');
    if (fs.existsSync(tokenPath)) {
      const data = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));

      // 1. Resolve email dynamically from token payload or ID token JWT
      if (data.id_token_email) {
        info.email = data.id_token_email;
      } else if (data.token?.id_token) {
        try {
          const parts = data.token.id_token.split('.');
          if (parts[1]) {
            const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
            if (payload.email) info.email = payload.email;
          }
        } catch {}
      }

      if (data.auth_method) info.auth_method = data.auth_method;

      // 2. Resolve active subscription tier dynamically via loadCodeAssist
      const accessToken = data.token?.access_token;
      if (accessToken) {
        // Fallback userinfo call if email not in token
        if (!info.email) {
          try {
            const userinfoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
              headers: { Authorization: `Bearer ${accessToken}` },
              signal: AbortSignal.timeout(3000)
            });
            if (userinfoRes.ok) {
              const uData = await userinfoRes.json();
              if (uData.email) info.email = uData.email;
            }
          } catch {}
        }

        try {
          const res = await fetch('https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'User-Agent': 'antigravity/1.11.5 linux/amd64'
            },
            body: JSON.stringify({}),
            signal: AbortSignal.timeout(4000)
          });
          if (res.ok) {
            const body = await res.json();
            if (body.paidTier?.name) {
              info.plan = body.paidTier.name;
              info.tier_id = body.paidTier.id || 'g1-pro-tier';
            } else if (body.currentTier?.id && body.currentTier.id !== 'free-tier') {
              info.plan = body.currentTier.name;
              info.tier_id = body.currentTier.id;
            } else if (body.currentTier?.name) {
              info.plan = body.currentTier.name;
              info.tier_id = body.currentTier.id;
            }
          }
        } catch (apiErr) {
          log('Failed to fetch loadCodeAssist tier:', apiErr.message);
        }
      }
    }
  } catch (err) {
    log('Failed to read antigravity oauth token for account info:', err.message);
  }

  cachedAccountInfo = info;
  lastAccountFetch = now;
  return info;
}

/**
 * Fetch and parse quota from `agy -p "/quota"`
 * Strictly parses only Gemini and Non-Gemini (5h and weekly)
 */
async function fetchQuotaFromCli() {
  const account = await getAccountInfo();

  return new Promise((resolve, reject) => {
    execFile('agy', ['-p', '/quota'], {
      timeout: 15000,
      env: {
        ...process.env,
        HOME: getProfileHome(require('./account-profiles').getActiveProfile()),
        ...(process.platform === 'win32'
          ? { USERPROFILE: getProfileHome(require('./account-profiles').getActiveProfile()) }
          : {})
      }
    }, (err, stdout, stderr) => {
      if (err) {
        log('Error executing agy -p "/quota":', err.message);
        return reject(err);
      }

      const lines = stdout.trim().split('\n').filter(Boolean);
      const quotas = {
        gemini: {
          label: 'Gemini Models',
          five_hour: null,
          weekly: null
        },
        non_gemini: {
          label: 'Non-Gemini (Claude & GPT)',
          five_hour: null,
          weekly: null
        }
      };

      for (const line of lines) {
        const parts = line.split('\t');
        if (parts.length < 3) continue;

        const category = parts[0]?.trim() || '';
        const type = parts[1]?.trim() || '';
        const pctStr = parts[2]?.trim() || '0%';
        const resetTime = parts[3]?.trim() || null;

        const remainingPct = parseInt(pctStr.replace('%', ''), 10);
        const usedPct = Math.max(0, 100 - remainingPct);
        const isWeekly = type.toLowerCase().includes('week');
        const windowKey = isWeekly ? 'weekly' : 'five_hour';

        const item = {
          label: isWeekly ? 'Weekly Limit' : '5-Hour Limit',
          window: isWeekly ? 'weekly' : '5h',
          remaining_percent: remainingPct,
          used_percent: usedPct,
          reset_time: resetTime,
          reset_in: getRelativeReset(resetTime)
        };

        if (category.toLowerCase().includes('gemini')) {
          quotas.gemini[windowKey] = item;
        } else {
          quotas.non_gemini[windowKey] = item;
        }
      }

      // Flat list for easy iteration
      const items = [
        {
          group: 'gemini',
          category: 'Gemini Models',
          window: '5h',
          label: 'Gemini (5 Jam)',
          ...(quotas.gemini.five_hour || {})
        },
        {
          group: 'gemini',
          category: 'Gemini Models',
          window: 'weekly',
          label: 'Gemini (Weekly)',
          ...(quotas.gemini.weekly || {})
        },
        {
          group: 'non_gemini',
          category: 'Non-Gemini (Claude & GPT)',
          window: '5h',
          label: 'Non-Gemini (5 Jam)',
          ...(quotas.non_gemini.five_hour || {})
        },
        {
          group: 'non_gemini',
          category: 'Non-Gemini (Claude & GPT)',
          window: 'weekly',
          label: 'Non-Gemini (Weekly)',
          ...(quotas.non_gemini.weekly || {})
        }
      ];

      const result = {
        status: 'ok',
        updated_at: new Date().toISOString(),
        account,
        quotas,
        items
      };

      resolve(result);
    });
  });
}

/**
 * Get current quota with caching and concurrent request deduplication
 */
async function getQuota({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedQuota && (now - lastFetchTime < CACHE_TTL_MS)) {
    return { ...cachedQuota, cached: true, cache_age_ms: now - lastFetchTime };
  }

  if (inFlightPromise) {
    return inFlightPromise;
  }

  inFlightPromise = (async () => {
    try {
      const data = await fetchQuotaFromCli();
      cachedQuota = data;
      lastFetchTime = Date.now();
      return { ...data, cached: false };
    } finally {
      inFlightPromise = null;
    }
  })();

  return inFlightPromise;
}

module.exports = {
  getQuota,
  getAccountInfo,
  clearQuotaCache
};
