/**
 * Live site health probe and 3-second Cloudflare Pages production auto-rollback.
 * Runs every 2 minutes from `cloudflare/public-watcher-worker`.
 */
import { sendFailureAlert } from './cloudAlerts';
import type { CloudEnv } from './cloudTypes';

export interface HealthProbeResult {
  ok: boolean;
  rootOk: boolean;
  apiOk: boolean;
  reason?: string;
}

export async function probePublicSiteHealth(
  origin: string,
  fetchImpl: typeof fetch = fetch
): Promise<HealthProbeResult> {
  const base = origin.replace(/\/+$/, '');
  try {
    const [rootRes, apiRes] = await Promise.all([
      fetchImpl(`${base}/`, { headers: { 'User-Agent': 'SpacePipe-Watchdog/1.0' } }),
      fetchImpl(`${base}/api/health`, { headers: { 'User-Agent': 'SpacePipe-Watchdog/1.0' } }),
    ]);
    const rootHtml = rootRes.ok ? await rootRes.text() : '';
    const rootOk = rootRes.ok && rootHtml.includes('id="root"');

    let apiOk = false;
    if (apiRes.ok) {
      const json = (await apiRes.json().catch(() => null)) as { ok?: boolean; db?: boolean } | null;
      apiOk = Boolean(json?.ok && json?.db);
    }

    if (rootOk && apiOk) return { ok: true, rootOk, apiOk };
    return {
      ok: false,
      rootOk,
      apiOk,
      reason: `root=${rootRes.status}(ok=${rootOk}) api=${apiRes.status}(ok=${apiOk})`,
    };
  } catch (err) {
    return {
      ok: false,
      rootOk: false,
      apiOk: false,
      reason: (err as Error)?.message || 'Health probe network error',
    };
  }
}

export interface RollbackOutcome {
  attempted: boolean;
  rolledBack: boolean;
  deploymentId?: string;
  message: string;
}

export async function rollbackPagesToPreviousHealthy(
  env: Partial<CloudEnv>,
  reason: string,
  fetchImpl: typeof fetch = fetch
): Promise<RollbackOutcome> {
  const token = (env.CF_ROLLBACK_API_TOKEN || '').trim();
  const accountId = (env.CF_ACCOUNT_ID || '').trim();
  const project = (env.CF_PAGES_PROJECT || 'spacepipe-studio').trim();

  if (!token || !accountId) {
    return {
      attempted: false,
      rolledBack: false,
      message: 'CF_ROLLBACK_API_TOKEN or CF_ACCOUNT_ID not configured — alert sent without rollback.',
    };
  }

  // Cooldown guard: prevent 2-minute watchdog from flip-flopping between two deployments
  if (env.CLOUD_DB) {
    try {
      const cutoff = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const recent = await env.CLOUD_DB.prepare(
        `SELECT COUNT(*) AS cnt FROM auto_heal_events
          WHERE category = 'rollback' AND status = 'completed' AND created_at >= ?`
      )
        .bind(cutoff)
        .first<{ cnt: number }>();
      if (Number(recent?.cnt || 0) > 0) {
        return {
          attempted: false,
          rolledBack: false,
          message: 'Rollback already executed within the last 30 minutes — skipping to avoid flip-flopping.',
        };
      }
    } catch {}
  }

  try {
    const [projRes, listRes] = await Promise.all([
      fetchImpl(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${project}`,
        { headers: { Authorization: `Bearer ${token}` } }
      ).catch(() => null),
      fetchImpl(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${project}/deployments?env=production&per_page=10`,
        { headers: { Authorization: `Bearer ${token}` } }
      ),
    ]);
    if (!listRes.ok) {
      return { attempted: true, rolledBack: false, message: `List deployments HTTP ${listRes.status}` };
    }
    let canonicalId = '';
    if (projRes && projRes.ok) {
      const projJson = (await projRes.json().catch(() => null)) as any;
      canonicalId = String(projJson?.result?.canonical_deployment?.id || '').trim();
    }
    const listJson = (await listRes.json()) as any;
    const deployments: any[] = listJson?.result || [];
    const successful = deployments.filter(
      d =>
        String(d?.environment || 'production').toLowerCase() === 'production' &&
        !d?.is_skipped &&
        String(d?.latest_stage?.status || '').toLowerCase() === 'success'
    );
    const currentId = canonicalId || (successful[0]?.id ? String(successful[0].id) : '');
    const currentIdx = currentId ? successful.findIndex(d => String(d?.id || '') === currentId) : -1;
    // Strictly select an OLDER deployment (after currentIdx in created_on DESC order) so we never roll forward to a newer broken deploy
    const olderCandidates =
      currentIdx >= 0
        ? successful.slice(currentIdx + 1)
        : successful.filter(d => d?.id && String(d.id) !== currentId);
    const prev = olderCandidates.find(d => d?.id && String(d.id) !== currentId) || null;
    if (!prev?.id) {
      return {
        attempted: true,
        rolledBack: false,
        message: 'No previous successful production deployment available for rollback.',
      };
    }

    const rbRes = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${project}/deployments/${prev.id}/rollback`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      }
    );
    if (!rbRes.ok) {
      return { attempted: true, rolledBack: false, message: `Rollback API HTTP ${rbRes.status}` };
    }

    if (env.CLOUD_DB) {
      await env.CLOUD_DB.prepare(
        `INSERT INTO auto_heal_events (id, error_signature, category, action_taken, status, details, created_at)
         VALUES (?, ?, 'rollback', 'pages_rollback', 'completed', ?, ?)`
      )
        .bind(crypto.randomUUID(), 'site_health_failure', `${reason} -> rolled back to ${prev.id}`.slice(0, 500), new Date().toISOString())
        .run()
        .catch(() => {});
    }

    return {
      attempted: true,
      rolledBack: true,
      deploymentId: String(prev.id),
      message: `Rolled back ${project} to previous healthy deployment ${prev.id}.`,
    };
  } catch (err) {
    return {
      attempted: true,
      rolledBack: false,
      message: (err as Error)?.message || 'Rollback call failed',
    };
  }
}

export async function runPublicHealthWatchdog(
  env: CloudEnv,
  origin: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ healthy: boolean; rolledBack: boolean; reason?: string }> {
  const first = await probePublicSiteHealth(origin, fetchImpl);
  if (first.ok) return { healthy: true, rolledBack: false };

  // Confirm after 5 seconds to avoid rolling back on a single transient edge hiccup
  await new Promise(resolve => setTimeout(resolve, 5000));
  const second = await probePublicSiteHealth(origin, fetchImpl);
  if (second.ok) return { healthy: true, rolledBack: false };

  const reason = second.reason || first.reason || 'Unknown outage';
  const rb = await rollbackPagesToPreviousHealthy(env, reason, fetchImpl);
  await sendFailureAlert(env, {
    category: 'system',
    title: rb.rolledBack ? 'Auto-rollback triggered on spacepipe.app' : 'spacepipe.app health check failing',
    message: `${reason}. ${rb.message}`,
    extra: {
      origin,
      rolledBack: rb.rolledBack,
      deploymentId: rb.deploymentId || 'none',
    },
  });
  return { healthy: false, rolledBack: rb.rolledBack, reason };
}
