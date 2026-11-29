'use strict';

const fs = require('fs');
const { execFile } = require('child_process');
const { log } = require('./config');

let cachedQuota = null;
let lastFetchTime = 0;
let inFlightPromise = null;
const CACHE_TTL_MS = 30 * 1000; // 30 seconds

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
 * Read account email and subscription details from Antigravity OAuth tokens
 */
function getAccountInfo() {
  const info = {
    email: 'gjuhdi@gmail.com',
    plan: 'Free Tier',
    tier_id: 'free-tier',
    auth_method: 'consumer'
  };

  try {
    const tokenPath = '/root/.gemini/antigravity-cli/antigravity-oauth-token';
    if (fs.existsSync(tokenPath)) {
      const data = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      if (data.id_token_email) info.email = data.id_token_email;
      if (data.auth_method) info.auth_method = data.auth_method;
    }
  } catch (err) {
    log('Failed to read antigravity oauth token for account info:', err.message);
  }

  return info;
}

/**
 * Fetch and parse quota from `agy -p "/quota"`
 * Strictly parses only Gemini and Non-Gemini (5h and weekly)
 */
function fetchQuotaFromCli() {
  return new Promise((resolve, reject) => {
    execFile('agy', ['-p', '/quota'], { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        log('Error executing agy -p "/quota":', err.message);
        return reject(err);
      }

      const account = getAccountInfo();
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
  getQuota
};
