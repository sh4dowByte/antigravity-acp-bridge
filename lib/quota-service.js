'use strict';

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
 * Fetch and parse quota from `agy -p "/quota"`
 */
function fetchQuotaFromCli() {
  return new Promise((resolve, reject) => {
    execFile('agy', ['-p', '/quota'], { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        log('Error executing agy -p "/quota":', err.message);
        return reject(err);
      }

      const lines = stdout.trim().split('\n').filter(Boolean);
      const quotas = [];
      const summary = {
        gemini: {},
        claude_gpt: {}
      };

      for (const line of lines) {
        const parts = line.split('\t');
        if (parts.length < 3) continue;

        const category = parts[0]?.trim();
        const type = parts[1]?.trim();
        const pctStr = parts[2]?.trim();
        const resetTime = parts[3]?.trim() || null;

        const remainingPct = parseInt(pctStr?.replace('%', '') || '0', 10);
        const usedPct = Math.max(0, 100 - remainingPct);
        const isWeekly = type.toLowerCase().includes('week');
        const windowKey = isWeekly ? 'weekly' : '5h';

        const item = {
          category,
          type,
          window: windowKey,
          remaining_percentage: remainingPct,
          used_percentage: usedPct,
          reset_time: resetTime,
          reset_in: getRelativeReset(resetTime)
        };
        quotas.push(item);

        const isGemini = category.toLowerCase().includes('gemini');
        const targetSummary = isGemini ? summary.gemini : summary.claude_gpt;
        if (isWeekly) {
          targetSummary.weekly_remaining_percent = remainingPct;
          targetSummary.weekly_reset_time = resetTime;
        } else {
          targetSummary.five_hour_remaining_percent = remainingPct;
          targetSummary.five_hour_reset_time = resetTime;
        }
      }

      const result = {
        status: 'ok',
        updated_at: new Date().toISOString(),
        quotas,
        summary,
        raw: stdout.trim()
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
