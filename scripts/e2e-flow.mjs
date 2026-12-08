#!/usr/bin/env node
// Сквозной тест Mezmo без денег и токенов: заглушки ЮKassa/Kie.ai/OpenRouter,
// реальный Go-сервер, реальная запись в SQLite и на диск.
//
// Запуск: scripts/e2e-stand.sh  (он поднимает заглушки и сервер)
// Отдельно: STAND_APP_URL=http://127.0.0.1:8090 node scripts/e2e-flow.mjs
//
// Результат уходит в статус-монитор WebBuddies, если заданы
// STATUS_INGEST_URL и STATUS_INGEST_TOKEN.

const APP = (process.env.STAND_APP_URL || 'http://127.0.0.1:8090').replace(/\/$/, '');
const STUB = (process.env.STUBS_SELF_URL || 'http://127.0.0.1:9099').replace(/\/$/, '');
const STATUS_TOKEN = process.env.STATUS_TOKEN || 'stand-status-token';
const INGEST_URL = process.env.STATUS_INGEST_URL || '';
const INGEST_TOKEN = process.env.STATUS_INGEST_TOKEN || '';
const PROJECT = process.env.STATUS_PROJECT || 'mezmo-song-com';
const COMMIT = process.env.GITHUB_SHA || process.env.GIT_COMMIT || '';

const started = new Date();
const steps = [];
const log = (...a) => console.log('·', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    steps.push({ name, status: 'pass', ms, ...(detail ? { error: detail } : {}) });
    log(`${name} — ok (${ms} мс)`);
    return true;
  } catch (e) {
    const ms = Date.now() - t0;
    steps.push({ name, status: 'fail', ms, error: String(e.message || e) });
    log(`${name} — FAIL: ${e.message || e}`);
    return false;
  }
}

async function req(path, opts = {}) {
  const res = await fetch(APP + path, {
    ...opts,
    headers: { Accept: 'application/json', ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  if (!res.ok) throw new Error(`${opts.method || 'GET'} ${path} → HTTP ${res.status} ${text.slice(0, 300)}`);
  return json;
}

async function waitFor(label, fn, timeoutMs = 60000, intervalMs = 1000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = String(e.message || e);
    }
    await sleep(intervalMs);
  }
  throw new Error(`${label}: не дождались за ${timeoutMs} мс${last ? ` (${last})` : ''}`);
}

const run = async () => {
  let ref = '';

  await step('settings', async () => {
    const s = await req('/api/public/settings');
    if (!s || typeof s !== 'object') throw new Error('пустой ответ настроек');
  });

  await step('flow', async () => {
    const f = await req('/api/public/flow?sid=status-e2e');
    if (!f || !Array.isArray(f.steps) || !f.steps.length) throw new Error('в ответе нет steps');
  });

  await step('draft', async () => {
    const d = await req('/api/flow/v1/draft', {
      method: 'POST',
      body: JSON.stringify({
        recipientName: 'Статус-канарейка',
        recipientGender: 'female',
        occasion: 'День рождения',
        emotion: 'Любовь',
        style: 'Pop Ballad',
        story: 'Короткая тестовая история для сквозного теста доставки песни.',
        vocalGender: 'female',
        relationship: 'Друг',
        email: 'status-canary@example.com',
        sessionId: 'status-e2e-' + Date.now(),
      }),
    });
    if (!d || !d.orderId) throw new Error('нет orderId');
    ref = d.orderId;
    log('заказ', ref);
  });

  await step('payment-branch', async () => {
    const b = await req(`/api/orders/${encodeURIComponent(ref)}/payment-branch`, {
      method: 'POST',
      body: JSON.stringify({ branch: 'ru', plan: 'onetime' }),
    });
    if (!b || !b.provider) throw new Error('нет провайдера в ответе');
    if (b.currency !== 'RUB') throw new Error('ожидалась валюта RUB, получено ' + b.currency);
  });

  await step('payment', async () => {
    const p = await req(`/api/orders/${encodeURIComponent(ref)}/initiate-payment`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'redirect' }),
    });
    const url = p && p.confirmationUrl;
    if (!url) throw new Error('нет confirmationUrl');
    const payId = url.split('/').filter(Boolean).pop();
    if (!payId) throw new Error('не разобрал id платежа из ' + url);
    // Заглушка ЮKassa: POST /pay/:id/succeed шлёт вебхук и редиректит обратно.
    const res = await fetch(`${STUB}/pay/${payId}/succeed`, { method: 'POST', redirect: 'manual' });
    if (![301, 302, 303, 307, 308, 200].includes(res.status)) {
      throw new Error(`заглушка оплаты ответила ${res.status}`);
    }
  });

  await step('paid', async () => {
    await waitFor('оплата', async () => {
      const s = await req(`/api/public/order/${encodeURIComponent(ref)}/status`);
      return s && s.paymentStatus === 'paid';
    }, 30000);
  });

  await step('delivery', async () => {
    const content = await waitFor('аудио', async () => {
      const c = await req(`/api/public/order/${encodeURIComponent(ref)}/content`);
      const tracks = (c?.orders || []).flatMap((o) => o.tracks || []);
      return tracks.length ? { ...c, tracks } : null;
    }, 90000);
    if (!content.tracks.length) throw new Error('пустой список треков');
    log('треков:', content.tracks.length);
  });

  await step('pipeline-health', async () => {
    const h = await req('/api/health', { headers: { Authorization: 'Bearer ' + STATUS_TOKEN } });
    const gen = h && h.checks && h.checks.generation;
    const analytics = h && h.checks && h.checks.analytics;
    if (!gen || !gen.last_success_at) throw new Error('generation.last_success_at пуст');
    if (!analytics || !analytics.last_success_at) throw new Error('analytics.last_success_at пуст');
    if (h.checks.payments && h.checks.payments.details && h.checks.payments.details.paid_24h < 1) {
      throw new Error('в payments.paid_24h нет оплаты');
    }
  });

  await step('email', async () => {
    const h = await req('/api/health', { headers: { Authorization: 'Bearer ' + STATUS_TOKEN } });
    const e = h && h.checks && h.checks.email;
    if (!e) throw new Error('нет компонента email');
    if (!e.ok) throw new Error(e.error || 'почта не отправилась');
  });

  const failed = steps.filter((s) => s.status === 'fail');
  const status = failed.length ? 'fail' : 'pass';
  const finished = new Date();
  const payload = {
    project: PROJECT,
    suite: 'e2e-stand',
    status,
    started_at: started.toISOString(),
    finished_at: finished.toISOString(),
    commit: COMMIT,
    run_url: process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : '',
    steps,
  };

  if (INGEST_URL && INGEST_TOKEN) {
    try {
      const res = await fetch(INGEST_URL.replace(/\/$/, '') + '/api/status/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + INGEST_TOKEN },
        body: JSON.stringify(payload),
      });
      log('результат отправлен в монитор:', res.status);
    } catch (e) {
      log('не удалось отправить результат в монитор:', e.message);
    }
  }

  console.log(status === 'pass' ? '✓ e2e: pass' : '✗ e2e: fail');
  for (const s of steps) {
    console.log(`  ${s.status === 'pass' ? '✓' : '✗'} ${s.name} (${s.ms} мс)${s.error ? ' — ' + s.error : ''}`);
  }
  process.exit(status === 'pass' ? 0 : 1);
};

run().catch((e) => {
  console.error('✗ e2e упал:', e.message);
  process.exit(1);
});
