import path from 'path';
import fs from 'fs';
import os from 'os';
import child_process from 'child_process';
import { promisify } from 'util';
import type { IncomingMessage, ServerResponse } from 'http';
import { ensureSliceAvailable } from './audioProxy';

const execFileAsync = promisify(child_process.execFile);

export interface VoiceAutoEnrollDeps {
  rootDir: string;
  getEnv?: () => Record<string, string | undefined>;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function sanitizeName(name: string): string {
  const cleaned = name
    .replace(/\.\./g, '_')
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/^-+/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'Speaker';
  return cleaned;
}

function isPathInsideDir(baseDir: string, candidatePath: string): boolean {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(candidatePath);
  if (process.platform === 'win32') {
    const bLower = base.toLowerCase();
    const rLower = resolved.toLowerCase();
    return rLower === bLower || rLower.startsWith(bLower + path.sep);
  }
  return resolved === base || resolved.startsWith(base + path.sep);
}

function isAllowedRemoteAudioUrl(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const h = u.hostname.toLowerCase();
  return (
    h === 'github.com' ||
    h === 'githubusercontent.com' ||
    h.endsWith('.githubusercontent.com') ||
    h === 'r2.dev' ||
    h.endsWith('.r2.dev')
  );
}

export function createVoiceProfileAutoEnrollHandler({ rootDir, getEnv }: VoiceAutoEnrollDeps) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
      return;
    }

    try {
      const host = req.headers.host || 'localhost:5000';
      const parsedUrl = new URL(req.url || '', `http://${host}`);
      const querySpeaker = parsedUrl.searchParams.get('speaker') || '';
      const queryFilename = parsedUrl.searchParams.get('filename') || '';
      const queryRole = parsedUrl.searchParams.get('role') || '';
      const queryStart = parsedUrl.searchParams.get('start_sec');
      const queryEnd = parsedUrl.searchParams.get('end_sec');

      const contentType = (req.headers['content-type'] || '').toLowerCase();
      const chunks: Buffer[] = [];

      req.on('data', chunk => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      req.on('end', async () => {
        try {
          let speaker = querySpeaker;
          let filename = queryFilename;
          let role = queryRole;
          let filePath = '';
          let startSec = queryStart ? parseFloat(queryStart) : undefined;
          let endSec = queryEnd ? parseFloat(queryEnd) : undefined;

          if (contentType.includes('application/json')) {
            const rawBody = Buffer.concat(chunks).toString('utf-8');
            let jsonBody: any = {};
            if (rawBody.trim()) {
              try {
                jsonBody = JSON.parse(rawBody);
              } catch (err: any) {
                sendJson(res, 400, { ok: false, error: `Invalid JSON body: ${err.message}` });
                return;
              }
            }
            speaker = jsonBody.speaker || speaker;
            role = jsonBody.role || role;
            if (jsonBody.start_sec !== undefined) startSec = parseFloat(jsonBody.start_sec);
            if (jsonBody.end_sec !== undefined) endSec = parseFloat(jsonBody.end_sec);

            filePath = jsonBody.file || jsonBody.audio_url || '';
          }

          if (!speaker) {
            sendJson(res, 400, { ok: false, error: 'Missing speaker parameter' });
            return;
          }

          const safeSpeaker = sanitizeName(speaker);

          // If binary file was uploaded directly in request body
          if (!filePath && chunks.length > 0 && !contentType.includes('application/json')) {
            const safeFile = sanitizeName(filename || 'recording.mp3');
            const uniqueName = `${Date.now()}-${safeFile}`;
            const targetDir = path.resolve(rootDir, 'speaker_samples', safeSpeaker);
            const publicDir = path.resolve(rootDir, 'public', 'speaker_samples', safeSpeaker);

            fs.mkdirSync(targetDir, { recursive: true });
            fs.mkdirSync(publicDir, { recursive: true });

            const fullDest = path.join(targetDir, uniqueName);
            const publicDest = path.join(publicDir, uniqueName);
            const buffer = Buffer.concat(chunks);

            fs.writeFileSync(fullDest, buffer);
            fs.writeFileSync(publicDest, buffer);

            filePath = fullDest;
          }

          if (!filePath) {
            sendJson(res, 400, { ok: false, error: 'No audio file or URL provided' });
            return;
          }

          // Validate & resolve audio source (allowlisted HTTPS URL or contained local file)
          let resolvedAudioPath = filePath;
          let passStartSec = startSec;
          let passEndSec = endSec;
          if (/^https?:\/\//i.test(filePath)) {
            if (!isAllowedRemoteAudioUrl(filePath)) {
              sendJson(res, 403, { ok: false, error: 'Audio URL host or protocol is not allowed' });
              return;
            }
            // Fast-path: slice remote episode audio via ensureSliceAvailable (uses R2 fast-start .m4a
            // or local slice cache) instead of downloading a multi-hundred-MB MP3 in Python.
            if (Number.isFinite(startSec) && Number.isFinite(endSec) && (endSec as number) > (startSec as number)) {
              try {
                const slicedPath = await ensureSliceAvailable(filePath, startSec as number, endSec as number);
                if (slicedPath && fs.existsSync(slicedPath)) {
                  resolvedAudioPath = slicedPath;
                  passStartSec = undefined;
                  passEndSec = undefined;
                }
              } catch {
                // Fall back to direct Python URL handling if slice extraction fails
              }
            }
          } else {
            const candidate = path.isAbsolute(filePath)
              ? path.resolve(filePath)
              : path.resolve(rootDir, filePath.replace(/^[/\\]+/, ''));
            if (!isPathInsideDir(rootDir, candidate)) {
              sendJson(res, 403, { ok: false, error: 'Audio file path must remain inside workspace root' });
              return;
            }
            resolvedAudioPath = candidate;
          }

          const safeRole = role ? sanitizeName(role) : '';
          const scriptPath = path.resolve(rootDir, 'scripts', 'enroll_speaker.py');
          const args = [
            scriptPath,
            '--speaker', safeSpeaker,
            '--file', resolvedAudioPath,
          ];
          if (safeRole) args.push('--role', safeRole);
          if (Number.isFinite(passStartSec)) args.push('--start_sec', String(passStartSec));
          if (Number.isFinite(passEndSec)) args.push('--end_sec', String(passEndSec));

          const env = getEnv ? getEnv() : {};
          const child = child_process.spawn('python', args, {
            cwd: rootDir,
            env: { ...process.env, ...env },
          });

          let stdout = '';
          let stderr = '';

          child.stdout.on('data', data => { stdout += data.toString(); });
          child.stderr.on('data', data => { stderr += data.toString(); });

          child.on('close', code => {
            if (code !== 0) {
              sendJson(res, 500, {
                ok: false,
                error: `Voice enrollment process failed (exit code ${code}): ${stderr || stdout}`,
              });
              return;
            }

            try {
              // Locate the JSON block in stdout
              const jsonStart = stdout.indexOf('{');
              const jsonEnd = stdout.lastIndexOf('}');
              if (jsonStart !== -1 && jsonEnd !== -1 && jsonEnd >= jsonStart) {
                const parsed = JSON.parse(stdout.slice(jsonStart, jsonEnd + 1));
                sendJson(res, 200, parsed);
              } else {
                sendJson(res, 200, { ok: true, raw: stdout });
              }
            } catch (err: any) {
              sendJson(res, 500, {
                ok: false,
                error: `Failed to parse enroll_speaker output: ${err.message}`,
                stdout,
                stderr,
              });
            }
          });
        } catch (err: any) {
          sendJson(res, 500, { ok: false, error: err.message || 'Auto-enroll handler error' });
        }
      });
    } catch (err: any) {
      sendJson(res, 500, { ok: false, error: err.message || 'Unexpected server error' });
    }
  };
}

/**
 * Loopback-only endpoint (`/api/voice-profiles/fast-rescan`) that:
 * - GET: returns whether the persistent voiceprint index (`voice_index/speaker_voiceprints.npz`) is ready.
 * - POST:
 *   1. Verifies the requested speaker exists as an enrolled 192-dim profile in `voice_profiles.json`.
 *   2. Fast Path (when `voice_index/speaker_voiceprints.npz` exists and `!force_full_scan`):
 *      Runs `scripts/voiceprint_index.py --scan-speaker` locally (~15-30 seconds!), applies verified
 *      labels + refreshes `transcripts_summary_index.json` & `logan_mentions`, and syncs changes to
 *      `origin/master` via a detached worktree.
 *   3. Fallback Path (no index yet or `force_full_scan: true`):
 *      Syncs `voice_profiles.json` to `origin/master` and dispatches `.github/workflows/fast_rescan_speaker.yml`.
 */
export function createVoiceProfileFastRescanHandler({ rootDir, getEnv }: VoiceAutoEnrollDeps) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const remote = req.socket?.remoteAddress;
    const isLoopback = !remote || remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!isLoopback) {
      sendJson(res, 403, { ok: false, error: 'This endpoint only accepts local requests.' });
      return;
    }

    const indexPath = path.resolve(rootDir, 'voice_index', 'speaker_voiceprints.npz');
    const metaPath = path.resolve(rootDir, 'voice_index', 'speaker_voiceprints_meta.json');

    if (req.method === 'GET') {
      let meta: Record<string, unknown> | null = null;
      if (fs.existsSync(metaPath)) {
        try {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        } catch {
          meta = null;
        }
      }
      sendJson(res, 200, {
        ok: true,
        indexReady: fs.existsSync(indexPath),
        meta,
      });
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', async () => {
      let wtDir = '';
      try {
        const raw = Buffer.concat(chunks).toString('utf-8').trim();
        const body = raw ? JSON.parse(raw) : {};
        const speakerRaw = String(body.speaker || '').trim();
        if (!speakerRaw) {
          sendJson(res, 400, { ok: false, error: 'Missing speaker name.' });
          return;
        }
        const minSimRaw = Number(body.min_similarity ?? 0.54);
        const minSim = Number.isFinite(minSimRaw) ? Math.min(0.9, Math.max(0.45, minSimRaw)).toFixed(2) : '0.54';
        const forceFullScan = Boolean(body.force_full_scan);

        const vpPath = path.resolve(rootDir, 'voice_profiles.json');
        if (!fs.existsSync(vpPath)) {
          sendJson(res, 404, { ok: false, error: 'voice_profiles.json not found.' });
          return;
        }
        const catalog = JSON.parse(fs.readFileSync(vpPath, 'utf-8'));
        const prof = catalog?.profiles?.[speakerRaw];
        if (!prof || !Array.isArray(prof.embedding) || prof.embedding.length !== 192) {
          sendJson(res, 400, {
            ok: false,
            error: `Speaker "${speakerRaw}" does not have a verified 192-dim voiceprint yet. Enroll a voice clip first.`,
          });
          return;
        }

        const env = { ...process.env, ...(getEnv ? getEnv() : {}) };

        // Fast Path: persistent voiceprint index exists -> instant screen (<0.1s) + Stage-2 verify (~15-30s)
        const scriptPath = path.resolve(rootDir, 'scripts', 'voiceprint_index.py');
        if (!forceFullScan && fs.existsSync(indexPath) && fs.existsSync(scriptPath)) {
          const pyOut = await execFileAsync(
            'python',
            [
              scriptPath,
              '--scan-speaker',
              speakerRaw,
              '--min-sim',
              minSim,
              '--workers',
              '12',
              '--refresh-logan-mentions',
            ],
            { cwd: rootDir, env, timeout: 300000, maxBuffer: 16 * 1024 * 1024 }
          );

          const marker = 'VOICEPRINT_SCAN_RESULT_JSON:';
          const lines = (pyOut.stdout || '').split(/\r?\n/);
          let parsedResult: any = null;
          for (let i = lines.length - 1; i >= 0; i--) {
            const idx = lines[i].indexOf(marker);
            if (idx !== -1) {
              parsedResult = JSON.parse(lines[i].slice(idx + marker.length).trim());
              break;
            }
          }
          if (!parsedResult || !parsedResult.ok) {
            throw new Error(`Instant voiceprint scan produced unexpected output: ${(pyOut.stderr || pyOut.stdout || '').slice(-400)}`);
          }

          // Best-effort sync of updated transcripts + voice profile to origin/master via detached worktree
          let syncedToGitHub = false;
          if (parsedResult.applied_episodes > 0) {
            try {
              await execFileAsync('git', ['fetch', 'origin', 'master'], { cwd: rootDir, env, timeout: 45000 });
              wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-voice-instant-sync-'));
              await execFileAsync('git', ['worktree', 'add', '--detach', wtDir, 'origin/master'], { cwd: rootDir, env, timeout: 60000 });

              const toStage: string[] = [];
              const copyIfExists = (relPath: string) => {
                const src = path.resolve(rootDir, relPath);
                if (!fs.existsSync(src)) return;
                const dst = path.join(wtDir, relPath);
                fs.mkdirSync(path.dirname(dst), { recursive: true });
                fs.copyFileSync(src, dst);
                toStage.push(relPath.replace(/\\/g, '/'));
              };

              copyIfExists('voice_profiles.json');
              copyIfExists('public/voice_profiles.json');
              copyIfExists('public/transcripts/transcripts_summary_index.json');
              copyIfExists('public/transcripts/speaker_label_audit.jsonl');
              copyIfExists('voice_index/speaker_voiceprints.npz');
              copyIfExists('voice_index/speaker_voiceprints_meta.json');

              for (const m of parsedResult.matches || []) {
                if (m?.tag && m?.turns > 0) {
                  copyIfExists(`public/transcripts/episodes/${m.tag}.json`);
                }
              }

              const loganDir = path.resolve(rootDir, 'public', 'logan_mentions');
              if (fs.existsSync(loganDir)) {
                for (const fn of fs.readdirSync(loganDir)) {
                  const sfp = path.join(loganDir, fn);
                  if (fs.statSync(sfp).isFile()) {
                    copyIfExists(path.join('public', 'logan_mentions', fn));
                  }
                }
              }

              if (toStage.length > 0) {
                await execFileAsync('git', ['add', '-f', '--', ...toStage], { cwd: wtDir, env, timeout: 30000 });
                const diffRes = await execFileAsync('git', ['status', '--porcelain'], { cwd: wtDir, env, timeout: 15000 });
                if (diffRes.stdout.trim().length > 0) {
                  await execFileAsync(
                    'git',
                    ['commit', '-m', `feat(transcripts): label '${speakerRaw}' across ${parsedResult.applied_episodes} Spaces via instant voiceprint index [skip ci]`],
                    { cwd: wtDir, env, timeout: 30000 }
                  );
                  await execFileAsync('git', ['push', 'origin', 'HEAD:master'], { cwd: wtDir, env, timeout: 60000 });
                  syncedToGitHub = true;
                }
              }
              await execFileAsync('git', ['worktree', 'remove', '--force', wtDir], { cwd: rootDir, env, timeout: 30000 });
              wtDir = '';
            } catch {
              // Local transcript updates already succeeded; GitHub sync is best-effort
            }
          }

          sendJson(res, 200, {
            ok: true,
            mode: 'instant_index',
            speaker: parsedResult.speaker || speakerRaw,
            elapsedSec: parsedResult.elapsed_sec,
            screenMs: parsedResult.screen_ms,
            episodesIndexed: parsedResult.episodes_indexed,
            clustersScreened: parsedResult.clusters_screened,
            shortlistCount: parsedResult.shortlist_count,
            stage2Checked: parsedResult.stage2_checked,
            appliedEpisodes: parsedResult.applied_episodes,
            appliedTurns: parsedResult.applied_turns,
            matches: parsedResult.matches || [],
            syncedToGitHub,
          });
          return;
        }

        // Cloud Fallback Path: sync voice_profiles.json + dispatch fast_rescan_speaker.yml
        await execFileAsync('git', ['fetch', 'origin', 'master'], { cwd: rootDir, env, timeout: 45000 });
        wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-voice-sync-'));
        await execFileAsync('git', ['worktree', 'add', '--detach', wtDir, 'origin/master'], { cwd: rootDir, env, timeout: 60000 });

        fs.copyFileSync(vpPath, path.join(wtDir, 'voice_profiles.json'));
        const pubVp = path.resolve(rootDir, 'public', 'voice_profiles.json');
        if (fs.existsSync(pubVp)) {
          fs.mkdirSync(path.join(wtDir, 'public'), { recursive: true });
          fs.copyFileSync(pubVp, path.join(wtDir, 'public', 'voice_profiles.json'));
        }

        const safeSpk = sanitizeName(speakerRaw);
        const toStage = ['voice_profiles.json', 'public/voice_profiles.json'];
        for (const relBase of ['speaker_samples', path.join('public', 'speaker_samples')]) {
          const srcSampleDir = path.resolve(rootDir, relBase, safeSpk);
          if (fs.existsSync(srcSampleDir)) {
            const dstSampleDir = path.join(wtDir, relBase, safeSpk);
            fs.mkdirSync(dstSampleDir, { recursive: true });
            for (const fn of fs.readdirSync(srcSampleDir)) {
              const sfp = path.join(srcSampleDir, fn);
              if (fs.statSync(sfp).isFile()) {
                fs.copyFileSync(sfp, path.join(dstSampleDir, fn));
                toStage.push(path.join(relBase, safeSpk, fn).replace(/\\/g, '/'));
              }
            }
          }
        }

        await execFileAsync('git', ['add', '-f', '--', ...toStage], { cwd: wtDir, env, timeout: 30000 });
        const diffRes = await execFileAsync('git', ['status', '--porcelain'], { cwd: wtDir, env, timeout: 15000 });
        if (diffRes.stdout.trim().length > 0) {
          await execFileAsync(
            'git',
            ['commit', '-m', `feat(voice): sync enrolled profile for ${speakerRaw} [skip ci]`],
            { cwd: wtDir, env, timeout: 30000 }
          );
          await execFileAsync('git', ['push', 'origin', 'HEAD:master'], { cwd: wtDir, env, timeout: 60000 });
        }
        await execFileAsync('git', ['worktree', 'remove', '--force', wtDir], { cwd: rootDir, env, timeout: 30000 });
        wtDir = '';

        // Dispatch fast_rescan_speaker.yml (uses index in cloud if present, else 16-shard scan)
        await execFileAsync(
          'gh',
          [
            'workflow',
            'run',
            'fast_rescan_speaker.yml',
            '--ref',
            'master',
            '-f',
            `speaker_name=${speakerRaw}`,
            '-f',
            `min_similarity=${minSim}`,
          ],
          { cwd: rootDir, env, timeout: 30000 }
        );

        let runUrl = '';
        try {
          await new Promise(r => setTimeout(r, 2500));
          const listOut = await execFileAsync(
            'gh',
            ['run', 'list', '--workflow=fast_rescan_speaker.yml', '--limit', '1', '--json', 'url,databaseId'],
            { cwd: rootDir, env, timeout: 15000 }
          );
          const runs = JSON.parse(listOut.stdout || '[]');
          if (Array.isArray(runs) && runs[0]?.url) {
            runUrl = String(runs[0].url);
          }
        } catch {
          // optional convenience URL
        }

        sendJson(res, 200, { ok: true, mode: 'cloud_sharded', speaker: speakerRaw, runUrl });
      } catch (err: any) {
        sendJson(res, 500, { ok: false, error: err?.stderr || err?.message || 'Failed to trigger archive scan.' });
      } finally {
        if (wtDir) {
          try {
            await execFileAsync('git', ['worktree', 'remove', '--force', wtDir], { cwd: rootDir, timeout: 15000 });
          } catch {
            try { fs.rmSync(wtDir, { recursive: true, force: true }); } catch {}
          }
        }
      }
    });
  };
}
