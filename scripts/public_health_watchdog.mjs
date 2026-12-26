#!/usr/bin/env node
/**
 * Standalone health check & Cloudflare Pages production rollback script.
 * Used by `.github/workflows/public_health_rollback.yml` or manual CLI runs.
 */
const ORIGIN = (process.env.PUBLIC_APP_ORIGIN || 'https://spacepipe.app').replace(/\/+$/, '');
const CF_TOKEN = (process.env.CLOUDFLARE_API_TOKEN || '').trim();
const CF_ACCOUNT = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
const CF_PROJECT = (process.env.CF_PAGES_PROJECT || 'spacepipe-studio').trim();
const FORCE_ROLLBACK = process.env.FORCE_ROLLBACK === 'true';
const SKIP_ROLLBACK = process.env.SKIP_ROLLBACK === 'true';

async function probe() {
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
}

async function rollback() {
  if (!CF_TOKEN || !CF_ACCOUNT) {
    console.error('[watchdog] Missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID; cannot roll back.');
    process.exit(1);
  }
  const listRes = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/pages/projects/${CF_PROJECT}/deployments?env=production&per_page=5`,
    { headers: { Authorization: `Bearer ${CF_TOKEN}` } }
  );
  if (!listRes.ok) {
    console.error(`[watchdog] Failed to list deployments: HTTP ${listRes.status}`);
    process.exit(1);
  }
  const listJson = await listRes.json();
  const okDeps = (listJson?.result || []).filter(
    d => String(d?.latest_stage?.status || '').toLowerCase() === 'success'
  );
  if (okDeps.length < 2) {
    console.error('[watchdog] No previous successful deployment found to roll back to.');
    process.exit(1);
  }
  const target = okDeps[1];
  console.log(`[watchdog] Rolling back ${CF_PROJECT} to deployment ${target.id}...`);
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
  const first = await probe();
  console.log('[watchdog] probe 1:', JSON.stringify(first));
  if (first.ok) return;

  await new Promise(r => setTimeout(r, 5000));
  const second = await probe();
  console.log('[watchdog] probe 2:', JSON.stringify(second));
  if (second.ok) return;

  if (SKIP_ROLLBACK) {
    console.error('[watchdog] Preview/smoke check unhealthy across 2 consecutive probes — failing without production rollback.');
    process.exit(1);
  }
  console.error('[watchdog] Site unhealthy across 2 consecutive probes — triggering rollback!');
  await rollback();
}

main().catch(err => {
  console.error('[watchdog] Fatal:', err);
  process.exit(1);
});
