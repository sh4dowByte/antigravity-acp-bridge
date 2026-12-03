import http from 'node:http';

const token = process.env.OPENCHAMBER_SERVICE_TOKEN;
const BRIDGE_QUOTA_URL = 'http://127.0.0.1:4141/v1/quota';

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function fetchBridgeQuota(refresh = false) {
  const url = refresh ? `${BRIDGE_QUOTA_URL}?refresh=true` : BRIDGE_QUOTA_URL;
  const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!resp.ok) {
    throw new Error(`Bridge returned HTTP ${resp.status}`);
  }
  return await resp.json();
}

function getTone(percentage) {
  if (percentage >= 50) return 'success';
  if (percentage >= 20) return 'warning';
  return 'error';
}

async function getStatusSectionData() {
  try {
    const data = await fetchBridgeQuota(false);
    const q = data.quotas || {};
    const account = data.account || {};

    const rows = [];

    // Header Note: Email & Plan (fully dynamic)
    const emailLabel = account.email || 'Akun Terhubung';
    const planLabel = account.plan || 'Antigravity';
    rows.push({
      kind: 'note',
      id: 'quota-account-plan',
      text: `Akun: ${emailLabel} · Plan: ${planLabel}`,
      tone: 'info'
    });

    // 1. Gemini (5 Jam)
    if (q.gemini?.five_hour) {
      const g5 = q.gemini.five_hour;
      rows.push({
        kind: 'line',
        id: 'gemini-5h',
        label: 'Gemini (5 Jam)',
        value: `${g5.remaining_percent}% (${g5.reset_in})`,
        dot: getTone(g5.remaining_percent),
        content: {
          kind: 'bar',
          value: g5.remaining_percent,
          tone: getTone(g5.remaining_percent)
        }
      });
    }

    // 2. Gemini (Weekly)
    if (q.gemini?.weekly) {
      const gw = q.gemini.weekly;
      rows.push({
        kind: 'line',
        id: 'gemini-weekly',
        label: 'Gemini (Weekly)',
        value: `${gw.remaining_percent}% (${gw.reset_in})`,
        dot: getTone(gw.remaining_percent),
        content: {
          kind: 'bar',
          value: gw.remaining_percent,
          tone: getTone(gw.remaining_percent)
        }
      });
    }

    // 3. Non-Gemini (5 Jam)
    if (q.non_gemini?.five_hour) {
      const ng5 = q.non_gemini.five_hour;
      rows.push({
        kind: 'line',
        id: 'non-gemini-5h',
        label: 'Non-Gemini (5 Jam)',
        value: `${ng5.remaining_percent}% (${ng5.reset_in})`,
        dot: getTone(ng5.remaining_percent),
        content: {
          kind: 'bar',
          value: ng5.remaining_percent,
          tone: getTone(ng5.remaining_percent)
        }
      });
    }

    // 4. Non-Gemini (Weekly)
    if (q.non_gemini?.weekly) {
      const ngw = q.non_gemini.weekly;
      rows.push({
        kind: 'line',
        id: 'non-gemini-weekly',
        label: 'Non-Gemini (Weekly)',
        value: `${ngw.remaining_percent}% (${ngw.reset_in})`,
        dot: getTone(ngw.remaining_percent),
        content: {
          kind: 'bar',
          value: ngw.remaining_percent,
          tone: getTone(ngw.remaining_percent)
        }
      });
    }

    return { rows };
  } catch (err) {
    return {
      rows: [
        {
          kind: 'note',
          id: 'quota-error',
          text: `Gagal membaca kuota dari Antigravity Bridge: ${err.message}`,
          tone: 'error'
        }
      ]
    };
  }
}

const server = http.createServer(async (req, res) => {
  if (token && req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401).end();
    return;
  }

  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  if (req.method === 'GET' && url.pathname === '/health') {
    return reply(res, 200, { status: 'ok' });
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    const statusResult = await getStatusSectionData();
    return reply(res, 200, statusResult);
  }

  if (req.method === 'GET' && (url.pathname === '/quota' || url.pathname === '/v1/quota')) {
    const refresh = url.searchParams.get('refresh') === 'true' || url.searchParams.get('force') === 'true';
    try {
      const quota = await fetchBridgeQuota(refresh);
      return reply(res, 200, quota);
    } catch (err) {
      return reply(res, 500, { status: 'error', error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/accounts') {
    try {
      const resp = await fetch('http://127.0.0.1:4141/v1/accounts', { signal: AbortSignal.timeout(5000) });
      return reply(res, resp.status, await resp.json());
    } catch (err) {
      return reply(res, 502, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/accounts/profiles') {
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096) return reply(res, 413, { error: 'Payload too large' });
      }
      const resp = await fetch('http://127.0.0.1:4141/v1/accounts/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(5000)
      });
      return reply(res, resp.status, await resp.json());
    } catch (err) {
      return reply(res, 502, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/accounts/switch') {
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096) return reply(res, 413, { error: 'Payload too large' });
      }
      const resp = await fetch('http://127.0.0.1:4141/v1/accounts/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(60000)
      });
      const result = await resp.json();
      return reply(res, resp.status, result);
    } catch (err) {
      return reply(res, 502, { error: err.message });
    }
  }

  res.writeHead(404).end('{}');
});

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT || '4591');
server.listen(port, '127.0.0.1', () => {
  console.log(`[antigravity-quota-service] Listening on 127.0.0.1:${port}`);
});
