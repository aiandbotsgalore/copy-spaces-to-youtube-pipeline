#!/usr/bin/env node
/**
 * Standalone health check & Cloudflare Pages production rollback script.
 * Used by `.github/workflows/public_health_rollback.yml`, preview smoke tests, or manual CLI runs.
 */
const ORIGIN = (process.env.PUBLIC_APP_ORIGIN || 'https://spacepipe.app').replace(/\/+$/, '');
const CF_TOKEN = (process.env.CLOUDFLARE_API_TOKEN || '').trim();
const CF_ACCOUNT = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
const CF_PROJECT = (process.env.CF_PAGES_PROJECT || 'spacepipe-studio').trim();
const FORCE_ROLLBACK = process.env.FORCE_ROLLBACK === 'true';
const SKIP_ROLLBACK = process.env.SKIP_ROLLBACK === 'true';

async function probe() {
  try {
    const [rootRes, apiRes] = await Promise.all([
      fetch(`${ORIGIN}/`, { headers: { 'User-Agent': 'SpacePipe-Watchdog/1.0' } }),
      fetch(`${ORIGIN}/api/health`, { headers: { 'User-Agent': 'SpacePipe-Watchdog/1.0' } }),
    ]);
    const html = rootRes.ok ? await rootRes.text() : '';
    const rootOk = rootRes.ok && html.includes('id="root"');
    let apiJson = null;
    if (apiRes.ok) {
      apiJson = await apiRes.json().catch(() => null);
    }
    const apiOk = Boolean(apiRes.ok && apiJson?.ok && apiJson?.db);
    return { ok: rootOk && apiOk, rootOk, apiOk, rootStatus: rootRes.status, apiStatus: apiRes.status, apiJson };
  } catch (err) {
    return { ok: false, rootOk: false, apiOk: false, error: err?.message || String(err) };
  }
}

async function rollback() {
  if (!CF_TOKEN || !CF_ACCOUNT) {
    console.error('[watchdog] Missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID; cannot roll back.');
    process.exit(1);
  }
  const [projRes, listRes] = await Promise.all([
    fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/pages/projects/${CF_PROJECT}`, {
      headers: { Authorization: `Bearer ${CF_TOKEN}` },
    }).catch(() => null),
    fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/pages/projects/${CF_PROJECT}/deployments?env=production&per_page=10`,
      { headers: { Authorization: `Bearer ${CF_TOKEN}` } }
    ),
  ]);
  if (!listRes.ok) {
    console.error(`[watchdog] Failed to list deployments: HTTP ${listRes.status}`);
    process.exit(1);
  }
  let canonicalId = '';
  if (projRes && projRes.ok) {
    const projJson = await projRes.json().catch(() => null);
    canonicalId = String(projJson?.result?.canonical_deployment?.id || '').trim();
  }
  const listJson = await listRes.json();
  const okDeps = (listJson?.result || []).filter(
    d =>
      String(d?.environment || 'production').toLowerCase() === 'production' &&
      !d?.is_skipped &&
      String(d?.latest_stage?.status || '').toLowerCase() === 'success'
  );
  const currentId = canonicalId || (okDeps[0]?.id ? String(okDeps[0].id) : '');
  const target = okDeps.find(d => d?.id && String(d.id) !== currentId) || null;
  if (!target?.id) {
    console.error('[watchdog] No previous successful production deployment found to roll back to.');
    process.exit(1);
  }
  console.log(`[watchdog] Rolling back ${CF_PROJECT} from ${currentId || 'unknown'} to deployment ${target.id}...`);
  const rbRes = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/pages/projects/${CF_PROJECT}/deployments/${target.id}/rollback`,
    { method: 'POST', headers: { Authorization: `Bearer ${CF_TOKEN}`, 'Content-Type': 'application/json' } }
  );
  if (!rbRes.ok) {
    console.error(`[watchdog] Rollback failed: HTTP ${rbRes.status}`);
    process.exit(1);
  }
  console.log(`[watchdog] Rollback succeeded -> ${target.id}`);
}

async function main() {
  if (FORCE_ROLLBACK) {
    await rollback();
    return;
  }
  const maxAttempts = SKIP_ROLLBACK ? 4 : 2;
  const delayMs = SKIP_ROLLBACK ? 4000 : 5000;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await probe();
    console.log(`[watchdog] probe ${attempt}/${maxAttempts}:`, JSON.stringify(result));
    if (result.ok) return;
    if (attempt < maxAttempts) {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }

  if (SKIP_ROLLBACK) {
    console.error(`[watchdog] Preview/smoke check unhealthy across ${maxAttempts} consecutive probes — failing without production rollback.`);
    process.exit(1);
  }
  console.error(`[watchdog] Site unhealthy across ${maxAttempts} consecutive probes — triggering rollback!`);
  await rollback();
}

main().catch(err => {
  console.error('[watchdog] Fatal:', err);
  process.exit(1);
});
