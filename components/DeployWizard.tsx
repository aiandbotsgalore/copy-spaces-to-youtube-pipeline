import React, { useState, useRef, useEffect } from 'react';
import {
  Rocket, CheckCircle, XCircle, Loader, Github, ExternalLink,
  AlertCircle, RefreshCw, SkipForward, Settings, ArrowRight, ChevronDown, List, Radio,
  Copy, Check, Rss, Play,
} from 'lucide-react';
import { EnhancedConfig, DeployStep, GitHubUser } from '../types';
import SetupProgressBar from './SetupProgressBar';
import {
  repoExists,
  createRepo,
  pushFile,
  enablePages,
  dataUrlToBase64,
  readDefaultBranchTextFile,
  isGitHubAppToken,
  inspectGitHubAppRepoAccess,
  dispatchWorkflow,
} from '../utils/github';
import { markDeployed } from '../utils/storage';
import {
  generateIngestYaml, generateIngestScript, generateReadme,
  generateQueueFile, generateTestAudioYaml, generateMonitorYaml,
  generateAutoDetectYaml, generateAutoDetectScript, generateWatchedHostsJson,
  extractPublicListId,
} from '../utils/templates';
import { createMachine } from '../utils/stateMachine';

interface Props {
  config: EnhancedConfig;
  githubUser?: GitHubUser | null;
  onUpdateConfig?: (updates: Partial<EnhancedConfig>) => void;
  onNavigate?: (panel: string) => void;
}

type DeployState = 'idle' | 'running' | 'done' | 'error';

const buildStepList = (config: EnhancedConfig): DeployStep[] => {
  const steps: DeployStep[] = [
    { id: 'validate', label: 'Validate configuration', status: 'pending' },
    { id: 'repo', label: 'Create or connect repository', status: 'pending' },
    { id: 'workflow', label: 'Push workflow files', status: 'pending' },
    { id: 'script', label: 'Push ingest script & requirements', status: 'pending' },
    { id: 'queue', label: 'Push queue files', status: 'pending' },
    { id: 'readme', label: 'Push documentation', status: 'pending' },
  ];
  if (config.artworkDataUrl) {
    steps.push({ id: 'artwork', label: 'Upload podcast artwork', status: 'pending' });
  }
  if (config.enableAutoWatch !== false) {
    steps.push({ id: 'autowatch', label: 'Push auto-watch X accounts workflow', status: 'pending' });
  }
  if (config.enableScheduledMonitoring) {
    steps.push({ id: 'monitor', label: 'Push monitor workflow', status: 'pending' });
  }
  steps.push({ id: 'pages', label: 'Configure GitHub Pages', status: 'pending' });
  return steps;
};

const StepRow: React.FC<{ step: DeployStep }> = ({ step }) => (
  <div className={`flex items-center gap-3 p-3 rounded-lg transition-colors ${
    step.status === 'running' ? 'bg-indigo-500/10' :
    step.status === 'done' ? 'bg-emerald-500/5' :
    step.status === 'error' ? 'bg-rose-500/10' : 'bg-slate-900/50'
  }`}>
    <div className="flex-shrink-0 w-5 h-5 flex items-center justify-center">
      {step.status === 'pending' && <span className="w-2 h-2 rounded-full bg-slate-700" aria-hidden="true" />}
      {step.status === 'running' && <Loader size={16} className="text-indigo-400 animate-spin" aria-hidden="true" />}
      {step.status === 'done' && <CheckCircle size={16} className="text-emerald-400" aria-hidden="true" />}
      {step.status === 'error' && <XCircle size={16} className="text-rose-400" aria-hidden="true" />}
    </div>
    <div className="flex-1 min-w-0">
      <span className={`text-sm break-words ${
        step.status === 'running' ? 'text-white font-medium' :
        step.status === 'done' ? 'text-emerald-300' :
        step.status === 'error' ? 'text-rose-400' : 'text-slate-400'
      }`}>{step.label}</span>
      {step.message && (
        <p className={`text-xs mt-0.5 break-words ${step.status === 'error' ? 'text-rose-400' : 'text-slate-400'}`}>
          {step.message}
        </p>
      )}
    </div>
  </div>
);

const DeployWizard: React.FC<Props> = ({ config, githubUser, onUpdateConfig, onNavigate }) => {
  const [steps, setSteps] = useState<DeployStep[]>([]);
  const [deployState, setDeployState] = useState<DeployState>('idle');
  const [repoUrl, setRepoUrl] = useState('');
  const [permissionFixUrl, setPermissionFixUrl] = useState('');
  const [permissionFixReason, setPermissionFixReason] = useState('');
  const [rssCopied, setRssCopied] = useState(false);
  const [rssCopyError, setRssCopyError] = useState('');
  const [showRssGuide, setShowRssGuide] = useState(false);
  const [showOptionalExtras, setShowOptionalExtras] = useState(false);
  const [testState, setTestState] = useState<'idle' | 'running' | 'dispatched' | 'error'>('idle');
  const [testError, setTestError] = useState('');
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  const deployingRef = useRef(false);
  const testingRef = useRef(false);
  const prevTargetRef = useRef('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const ownerTrimmed = config.ownerName.trim();
  const repoTrimmed = config.repoName.trim();
  const targetKey = `${config.githubToken}|${ownerTrimmed}|${repoTrimmed}`;
  useEffect(() => {
    if (prevTargetRef.current && prevTargetRef.current !== targetKey && !deployingRef.current) {
      setRssCopied(false);
      setRssCopyError('');
      setTestState('idle');
      setTestError('');
      setPermissionFixUrl('');
      setPermissionFixReason('');
      setRepoUrl('');
    }
    prevTargetRef.current = targetKey;
  }, [targetKey]);
  const rssUrl =
    ownerTrimmed && repoTrimmed
      ? `https://${encodeURIComponent(ownerTrimmed)}.github.io/${encodeURIComponent(repoTrimmed)}/podcast.xml`
      : '';

  const handleCopyRss = () => {
    if (!rssUrl) return;
    if (!navigator.clipboard?.writeText) {
      setRssCopyError('Clipboard unavailable in this browser. Copy the link manually.');
      return;
    }
    setRssCopyError('');
    navigator.clipboard.writeText(rssUrl).then(() => {
      if (!mountedRef.current) return;
      setRssCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setRssCopied(false);
      }, 2000);
    }).catch(() => {
      if (!mountedRef.current) return;
      setRssCopied(false);
      setRssCopyError('Could not copy automatically. Select and copy the link above.');
    });
  };

  const handleRunHealthTest = async () => {
    if (!config.githubToken || !ownerTrimmed || !repoTrimmed || testingRef.current) return;
    testingRef.current = true;
    setTestState('running');
    setTestError('');
    try {
      await dispatchWorkflow(
        config.githubToken,
        ownerTrimmed,
        repoTrimmed,
        'test_audio.yml',
        {}
      );
      if (!mountedRef.current) return;
      setTestState('dispatched');
    } catch (err) {
      if (!mountedRef.current) return;
      setTestState('error');
      setTestError((err as Error).message || 'Could not start the test workflow.');
    } finally {
      testingRef.current = false;
    }
  };

  const machineRef = useRef(
    createMachine<DeployState, 'START' | 'FINISH' | 'FAIL' | 'RESET'>(
      {
        id: 'deploy-wizard',
        initial: 'idle',
        states: {
          idle: { START: 'running' },
          running: { FINISH: 'done', FAIL: 'error', RESET: 'idle' },
          done: { START: 'running', RESET: 'idle' },
          error: { START: 'running', RESET: 'idle' },
        },
        onTransition: (_from, to) => setDeployState(to),
      },
      {}
    )
  );

  const isReady = Boolean(config.githubToken && ownerTrimmed && repoTrimmed);

  const update = (setter: React.Dispatch<React.SetStateAction<DeployStep[]>>, id: string, updates: Partial<DeployStep>) => {
    if (!mountedRef.current) return;
    setter(prev => prev.map(s => s.id === id ? { ...s, ...updates } : s));
  };

  /**
   * Main deploy function.
   * @param skipIds — set of step IDs already done (used for resume-after-error)
   */
  const deploy = async (skipIds: Set<string> = new Set()) => {
    if (deployingRef.current || deployState === 'running') return;
    deployingRef.current = true;
    const isResume = skipIds.size > 0;
    const freshSteps = buildStepList(config);

    // Restore 'done' status for skipped steps, keep others pending
    const initialised: DeployStep[] = freshSteps.map(s =>
      skipIds.has(s.id)
        ? { ...s, status: 'done' as const, message: 'Already completed' }
        : { ...s, status: 'pending' as const, message: undefined }
    );
    setSteps(initialised);
    machineRef.current.send('START');
    if (!isResume) setRepoUrl('');
    setPermissionFixUrl('');
    setPermissionFixReason('');

    const upd = (id: string, u: Partial<DeployStep>) => update(setSteps, id, u);
    const skip = (id: string) => skipIds.has(id);

    const token = config.githubToken;
    const owner = ownerTrimmed;
    const repo = repoTrimmed;
    const fullRepoUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    let currentStepId = 'validate';
    let resolvedPermissionFixUrl = '';

    try {
      // ── Step 1: Validate ─────────────────────────────────────────────
      if (!skip('validate')) {
        currentStepId = 'validate';
        upd('validate', { status: 'running' });
        if (!token || !owner || !repo)
          throw Object.assign(new Error('Missing token, owner, or repo name.'), { stepId: 'validate' });
        if (config.batchUrls?.some(u => u.trim() && !u.startsWith('http')))
          throw Object.assign(new Error('Some batch URLs appear invalid.'), { stepId: 'validate' });
        upd('validate', { status: 'done', message: `Targeting ${owner}/${repo}` });
      }

      // ── Step 2: Repo ─────────────────────────────────────────────────
      if (!skip('repo')) {
        currentStepId = 'repo';
        upd('repo', { status: 'running' });
        const exists = await repoExists(token, owner, repo);
        if (!exists) {
          await createRepo(token, repo, config.podcastDescription || `${config.podcastTitle} — SpacePipe`);
          upd('repo', { status: 'done', message: 'Created new repository' });
        } else {
          upd('repo', { status: 'done', message: isResume ? 'Repo verified' : 'Connected to existing repository' });
        }
        if (mountedRef.current) setRepoUrl(fullRepoUrl);
        if (!exists) await new Promise(r => setTimeout(r, 2000));
      }

      // ── Step 3: Workflow files ────────────────────────────────────────
      if (!skip('workflow')) {
        currentStepId = 'workflow';
        upd('workflow', { status: 'running' });
        if (isGitHubAppToken(token)) {
          const access = await inspectGitHubAppRepoAccess(token, owner, repo);
          if (!access.installedOnRepo) {
            resolvedPermissionFixUrl = access.installationHtmlUrl;
            if (mountedRef.current) {
              setPermissionFixUrl(access.installationHtmlUrl);
              setPermissionFixReason(
                `SpacePipe doesn't have permission to write to ${owner}/${repo} yet. Approve this repository in the SpacePipe GitHub App settings, then tap Resume.`
              );
            }
            throw Object.assign(
              new Error(`SpacePipe GitHub App is not approved for ${owner}/${repo} yet.`),
              { stepId: 'workflow' }
            );
          }
          if (!access.hasWorkflowsWrite || !access.hasContentsWrite) {
            resolvedPermissionFixUrl = access.installationHtmlUrl;
            if (mountedRef.current) {
              setPermissionFixUrl(access.installationHtmlUrl);
              setPermissionFixReason(
                `Your SpacePipe GitHub App installation needs Workflows & Contents write permission on ${owner}/${repo}. Open GitHub App settings, approve the permissions, then tap Resume.`
              );
            }
            throw Object.assign(
              new Error(`Missing Workflows write permission for ${owner}/${repo}.`),
              { stepId: 'workflow' }
            );
          }
        }
        await pushFile(token, owner, repo, '.github/workflows/ingest.yml', generateIngestYaml(config), 'ci: update SpacePipe ingest workflow');
        await pushFile(token, owner, repo, '.github/workflows/test_audio.yml', generateTestAudioYaml(config), 'ci: update audio test workflow');
        upd('workflow', { status: 'done' });
      }

      // ── Step 4: Script + requirements ────────────────────────────────
      if (!skip('script')) {
        currentStepId = 'script';
        upd('script', { status: 'running' });
        await pushFile(token, owner, repo, 'scripts/ingest.sh', generateIngestScript(config), 'chore: update ingest script');
        const requirements = 'yt-dlp\n';
        await pushFile(token, owner, repo, 'requirements.txt', requirements, 'chore: update requirements.txt');
        upd('script', { status: 'done' });
      }

      // ── Step 5: Queue files ───────────────────────────────────────────
      if (!skip('queue')) {
        currentStepId = 'queue';
        upd('queue', { status: 'running' });
        await pushFile(
          token, owner, repo, 'space_queue.txt',
          '# SpacePipe: paste a URL here and commit to trigger the pipeline\n',
          'chore: initialize space queue [skip ci]'
        );
        const batchContent = config.batchUrls?.filter(u => u.trim()).length > 0
          ? generateQueueFile(config)
          : '';
        await pushFile(token, owner, repo, 'batch_queue.txt', batchContent, 'chore: update batch queue');
        upd('queue', { status: 'done' });
      }

      // ── Step 6: README ────────────────────────────────────────────────
      if (!skip('readme')) {
        currentStepId = 'readme';
        upd('readme', { status: 'running' });
        await pushFile(token, owner, repo, 'README.md', generateReadme(config), 'docs: update SpacePipe README');
        upd('readme', { status: 'done' });
      }

      // ── Step 7: Artwork (conditional) ────────────────────────────────
      if (!skip('artwork') && freshSteps.find(s => s.id === 'artwork')) {
        currentStepId = 'artwork';
        upd('artwork', { status: 'running' });
        try {
          const base64 = await dataUrlToBase64(config.artworkDataUrl);
          await pushFile(token, owner, repo, 'artwork.jpg', base64, 'chore: update podcast artwork', true);
          upd('artwork', { status: 'done' });
        } catch (e) {
          upd('artwork', { status: 'error', message: `Artwork upload failed: ${(e as Error).message}` });
          // Non-fatal — continue
        }
      }

      // ── Step 8: Auto-Watch X accounts (conditional) ───────────────────
      if (!skip('autowatch') && freshSteps.find(s => s.id === 'autowatch')) {
        currentStepId = 'autowatch';
        upd('autowatch', { status: 'running' });
        const isOriginDemoRepo =
          !__PUBLIC_BUILD__ &&
          owner.toLowerCase() === 'aiandbotsgalore' &&
          repo.toLowerCase() === 'copy-spaces-to-youtube-pipeline';
        if (isOriginDemoRepo) {
          upd('autowatch', { status: 'done', message: 'Preserved existing production auto-watch config' });
        } else {
          await pushFile(token, owner, repo, '.github/workflows/auto_detect_spaces.yml', generateAutoDetectYaml(config), 'ci: add SpacePipe auto-watch X accounts workflow');
          await pushFile(token, owner, repo, 'scripts/auto_detect_spaces.mjs', generateAutoDetectScript(config), 'chore: add auto-detect Spaces scanner script');
          const existingWatched = await readDefaultBranchTextFile(token, owner, repo, 'config/watched_hosts.json').catch(() => null);
          const configuredListId = extractPublicListId(config.publicListId);
          if (!existingWatched) {
            await pushFile(token, owner, repo, 'config/watched_hosts.json', generateWatchedHostsJson(config), 'chore: initialize watched X accounts list');
          } else if (configuredListId) {
            try {
              const parsed = JSON.parse(existingWatched);
              if (parsed && typeof parsed === 'object' && parsed.publicListId !== configuredListId) {
                const updated = {
                  publicListId: configuredListId,
                  publicListUrl: `https://x.com/i/lists/${configuredListId}`,
                  ...parsed,
                };
                updated.publicListId = configuredListId;
                updated.publicListUrl = `https://x.com/i/lists/${configuredListId}`;
                await pushFile(
                  token,
                  owner,
                  repo,
                  'config/watched_hosts.json',
                  JSON.stringify(updated, null, 2) + '\n',
                  'chore: update public X List for zero-cookie auto-watch'
                );
              }
            } catch {
              // Keep existing non-JSON file untouched
            }
          }
          upd('autowatch', {
            status: 'done',
            message: configuredListId
              ? `Public X List #${configuredListId} (Zero cookies)`
              : `Scheduled (${config.autoWatchCron || '13 * * * *'})`,
          });
        }
      }

      // ── Step 9: Monitor workflow (conditional) ────────────────────────
      if (!skip('monitor') && freshSteps.find(s => s.id === 'monitor')) {
        currentStepId = 'monitor';
        upd('monitor', { status: 'running' });
        await pushFile(token, owner, repo, '.github/workflows/monitor.yml', generateMonitorYaml(config), 'ci: update batch queue monitor workflow');
        upd('monitor', { status: 'done' });
      }

      // ── Step 10: GitHub Pages ─────────────────────────────────────────
      if (!skip('pages')) {
        currentStepId = 'pages';
        upd('pages', { status: 'running' });
        try {
          await enablePages(token, owner, repo);
          upd('pages', { status: 'done', message: 'Pages configured for Actions deployment' });
        } catch {
          upd('pages', { status: 'done', message: 'Pages will activate on first successful workflow run' });
        }
      }

      markDeployed(owner, repo);
      if (mountedRef.current) machineRef.current.send('FINISH');
    } catch (e) {
      if (!mountedRef.current) return;
      const err = e as Error & { stepId?: string; status?: number };
      const failId = err.stepId || currentStepId;
      if (
        !resolvedPermissionFixUrl &&
        (err.status === 403 || /resource not accessible by integration|workflows write|not approved/i.test(err.message || ''))
      ) {
        setPermissionFixUrl('https://github.com/apps/spacepipe/installations/new');
        setPermissionFixReason(
          isGitHubAppToken(token)
            ? `GitHub blocked installing workflow files into ${owner}/${repo}. Open SpacePipe on GitHub, make sure ${owner}/${repo} is selected under Repository Access (and accept any pending permission updates), then tap Resume.`
            : `Your Personal Access Token is missing Workflows (Read & write) permission for ${owner}/${repo}. Update the token permissions on GitHub or reconnect with 1-Click GitHub Sign-In.`
        );
      }
      setSteps(prev => prev.map(s =>
        s.id === failId ? { ...s, status: 'error', message: err.message } :
        s.status === 'running' ? { ...s, status: 'error' } : s
      ));
      machineRef.current.send('FAIL');
    } finally {
      deployingRef.current = false;
    }
  };

  const resume = () => {
    const doneIds = new Set<string>(steps.filter(s => s.status === 'done').map(s => s.id));
    deploy(doneIds);
  };

  const hasDoneSteps = steps.some(s => s.status === 'done');

  const targetSlug =
    config.ownerName.trim() && config.repoName.trim()
      ? `${config.ownerName.trim()}/${config.repoName.trim()}`
      : 'your GitHub repository';
  const rawPublicList = (config.publicListId || '').trim();
  const parsedPublicListId = extractPublicListId(rawPublicList);
  const hasInvalidPublicList = rawPublicList.length > 0 && !parsedPublicListId;

  return (
    <div
      data-component="deploy-wizard"
      data-state={deployState}
      className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 pb-40 md:pb-28 max-w-3xl mx-auto w-full"
    >
      <SetupProgressBar
        config={config}
        githubUser={githubUser}
        activePage="deploy"
        onNavigate={onNavigate}
      />

      <div className="mb-8">
        <h2 className="text-2xl font-bold text-white mb-2">Step 3: Install SpacePipe Files</h2>
        <p className="text-slate-400 text-sm leading-relaxed">
          This automatically copies the SpacePipe downloader, transcriber, and podcast RSS setup into{' '}
          <span className="text-slate-200 font-mono text-xs">{targetSlug}</span> — nothing to code manually.
        </p>
      </div>

      {!isReady ? (
        <div className="space-y-5">
          <div className="p-5 sm:p-6 bg-slate-900 border border-slate-800 rounded-xl space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 bg-amber-500/10 border border-amber-500/30 rounded-xl shrink-0">
                <AlertCircle size={18} className="text-amber-400" />
              </div>
              <div>
                <p className="text-sm font-semibold text-white">
                  {!config.githubToken
                    ? 'First, connect your GitHub account (Step 1)'
                    : 'Next, pick your archive repository (Step 2)'}
                </p>
                <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                  {!config.githubToken
                    ? 'SpacePipe needs your GitHub login so it can install the automated downloader and podcast feed for you.'
                    : 'Your GitHub account is connected! Choose or name the repository where your archived Spaces should live, then come right back here.'}
                </p>
              </div>
            </div>

            <div className="space-y-2 text-xs pt-1">
              <div className="flex items-center justify-between p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <span className="flex items-center gap-2 text-slate-300">
                  <CheckCircle size={14} className={config.githubToken ? 'text-emerald-400' : 'text-slate-600'} />
                  1. Connect GitHub Account
                </span>
                <span className={config.githubToken ? 'text-emerald-400 font-medium' : 'text-amber-400 font-medium'}>
                  {config.githubToken ? 'Connected' : 'Needed'}
                </span>
              </div>
              <div className="flex items-center justify-between p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <span className="flex items-center gap-2 text-slate-300">
                  <CheckCircle size={14} className={config.ownerName && config.repoName ? 'text-emerald-400' : 'text-slate-600'} />
                  2. Pick Archive Repository
                </span>
                <span className={config.ownerName && config.repoName ? 'text-emerald-400 font-mono' : 'text-amber-400 font-medium'}>
                  {config.ownerName && config.repoName ? `${config.ownerName}/${config.repoName}` : 'Not picked yet'}
                </span>
              </div>
            </div>

            {onNavigate && (
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                {!config.githubToken ? (
                  <button
                    type="button"
                    onClick={() => onNavigate('github')}
                    className="inline-flex items-center gap-2 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg transition-colors cursor-pointer"
                  >
                    <Github size={14} />
                    <span>Go to Step 1: Connect GitHub</span>
                    <ArrowRight size={14} />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onNavigate('config')}
                    className="inline-flex items-center gap-2 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg transition-colors cursor-pointer"
                  >
                    <Settings size={14} />
                    <span>Go to Step 2: Pick Your Repository</span>
                    <ArrowRight size={14} />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Preview of what gets deployed */}
          <div className="p-5 bg-slate-900/60 border border-slate-800/80 rounded-xl space-y-2.5">
            <p className="text-xs font-semibold text-slate-300">What this 1-click install adds for you</p>
            <ul className="space-y-1.5 text-xs text-slate-400">
              <li>• <strong className="text-slate-300">Automated Space Downloader</strong> — saves audio &amp; transcripts whenever you paste a link</li>
              <li>• <strong className="text-slate-300">Podcast RSS Feed</strong> — publishes a ready-to-use feed for YouTube &amp; Apple Podcasts</li>
              <li>• <strong className="text-slate-300">Queue &amp; Auto-Watch Files</strong> — lets you queue links or monitor chosen X accounts</li>
            </ul>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Pre-flight summary */}
          {deployState === 'idle' && (
            <div className="p-5 sm:p-6 bg-slate-900 border border-slate-800 rounded-xl space-y-4">
              <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Ready to install</p>
              <div className="space-y-2 text-sm text-slate-400">
                <div className="flex justify-between gap-4"><span>Repository</span><span className="text-slate-200 font-mono text-xs truncate">{config.ownerName}/{config.repoName}</span></div>
                <div className="flex justify-between gap-4"><span>Podcast Name</span><span className="text-slate-200 text-right truncate max-w-56">{config.podcastTitle}</span></div>
                <div className="flex justify-between gap-4"><span>Transcription</span><span className={config.enableTranscription ? 'text-emerald-400' : 'text-slate-500'}>{config.enableTranscription ? 'Enabled' : 'Disabled'}</span></div>
                <div className="flex justify-between gap-4">
                  <span>Auto-Watch X Accounts</span>
                  <span className={config.enableAutoWatch !== false ? 'text-emerald-400' : 'text-slate-500'}>
                    {config.enableAutoWatch !== false
                      ? extractPublicListId(config.publicListId)
                        ? 'Public X List (Zero cookies)'
                        : `Enabled (${config.autoWatchCron || '13 * * * *'})`
                      : 'Disabled'}
                  </span>
                </div>
                <div className="flex justify-between gap-4"><span>Artwork</span><span className={config.artworkDataUrl ? 'text-emerald-400' : 'text-slate-500'}>{config.artworkDataUrl ? 'Upload JPEG' : config.imageUrl ? 'URL linked' : 'Default'}</span></div>
              </div>

              {onUpdateConfig && (
                <div className="p-3.5 rounded-lg bg-slate-950/70 border border-slate-800 space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <label
                      htmlFor="deploy-public-x-list"
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-200"
                    >
                      <List size={13} className="text-indigo-400" />
                      <span>Optional: Auto-Watch a Public X List</span>
                    </label>
                    <span className="text-[11px] text-emerald-400 font-medium">Zero X cookies</span>
                  </div>
                  <p className="text-[11px] text-slate-400 leading-relaxed">
                    Paste a public X List link to archive Spaces automatically — or leave blank to paste links manually.
                  </p>
                  <input
                    id="deploy-public-x-list"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={hasInvalidPublicList}
                    aria-describedby={hasInvalidPublicList ? 'deploy-public-x-list-error' : undefined}
                    value={config.publicListId || ''}
                    onChange={e => {
                      const val = e.target.value;
                      const parsed = extractPublicListId(val);
                      onUpdateConfig({
                        publicListId: val,
                        ...(parsed ? { enableAutoWatch: true } : {}),
                      });
                    }}
                    placeholder="https://x.com/i/lists/1234567890123456789 (optional)"
                    className={`w-full min-h-[44px] sm:min-h-0 bg-slate-900 border rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors ${
                      hasInvalidPublicList
                        ? 'border-rose-500/60 focus:border-rose-400 focus-visible:ring-rose-500/40'
                        : parsedPublicListId
                          ? 'border-emerald-500/50 focus:border-emerald-400 focus-visible:ring-emerald-500/40'
                          : 'border-slate-700 focus:border-indigo-500'
                    }`}
                  />
                  {parsedPublicListId && (
                    <p className="text-[11px] text-emerald-400 font-medium">
                      Ready: Auto-Watch will scan Public X List #{parsedPublicListId} with zero X cookies.
                    </p>
                  )}
                  {hasInvalidPublicList && (
                    <p id="deploy-public-x-list-error" role="alert" className="text-[11px] text-rose-400 break-words">
                      Paste a full <code className="text-rose-300 break-all">https://x.com/i/lists/...</code> link or numeric List ID.
                    </p>
                  )}
                  <details className="pt-1 text-[11px] text-slate-400">
                    <summary className="cursor-pointer select-none min-h-[36px] sm:min-h-0 flex items-center text-indigo-300 hover:text-indigo-200 font-medium">
                      Why use a Public X List &amp; how to make one (30 sec)
                    </summary>
                    <div className="mt-2 space-y-1.5 pl-2 border-l border-slate-800 leading-relaxed">
                      <p>
                        <strong className="text-slate-200">Why it helps:</strong> SpacePipe can watch a single Public X List and automatically archive new Spaces from everyone on it — with <strong className="text-emerald-300">zero X login cookies</strong>.
                      </p>
                      <ol className="list-decimal pl-4 space-y-1">
                        <li>Open <strong>X</strong> (phone app or website) and tap <strong>Lists</strong>.</li>
                        <li>Tap <strong>New List</strong>, give it any name, and leave <strong>Private OFF</strong> (must be Public).</li>
                        <li>Add the hosts/accounts you want recorded, open the list, tap <strong>Share → Copy link</strong>, and paste it above.</li>
                      </ol>
                      <p className="text-slate-500">Not ready yet? Leave this blank — you can still paste Space links manually or add a List later in Features.</p>
                    </div>
                  </details>
                </div>
              )}

              <button
                type="button"
                onClick={() => deploy()}
                className="w-full min-h-[44px] flex items-center justify-center gap-2 px-4 py-3 bg-indigo-600 hover:bg-indigo-500 text-white font-semibold rounded-lg shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 transition-all active:scale-95 cursor-pointer"
              >
                <Rocket size={18} aria-hidden="true" />
                Install SpacePipe in 1 Click
              </button>
            </div>
          )}

          {/* Steps progress */}
          {steps.length > 0 && (
            <div className="space-y-2" aria-busy={deployState === 'running'} aria-live="polite">
              {steps.map(step => <StepRow key={step.id} step={step} />)}
            </div>
          )}

          {/* Success Celebration & Handoff to Step 4 */}
          {deployState === 'done' && (
            <div
              data-component="deploy-success-card"
              className="p-5 sm:p-6 bg-emerald-500/10 border border-emerald-500/30 rounded-xl space-y-4"
            >
              <div className="flex items-start gap-3">
                <CheckCircle size={22} className="text-emerald-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-base font-semibold text-white">
                    SpacePipe is installed in <span className="font-mono text-emerald-300">{config.ownerName}/{config.repoName}</span>!
                  </h3>
                  <p className="text-sm text-slate-300 leading-relaxed">
                    Your automated downloader, transcript setup, and podcast RSS feed are ready to go. Head to Command Center to archive your first Space.
                  </p>
                  {parsedPublicListId && (
                    <p className="text-xs text-emerald-300 font-medium pt-0.5">
                      Hands-free Auto-Watch is active for Public X List #{parsedPublicListId} (zero X cookies).
                    </p>
                  )}
                </div>
              </div>

              {onNavigate && (
                <div className="grid sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => onNavigate('dashboard')}
                    className="inline-flex items-center justify-center gap-2 px-5 py-3 bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-semibold rounded-lg shadow-lg transition-colors cursor-pointer"
                  >
                    <span>Go to Command Center</span>
                    <ArrowRight size={16} />
                  </button>
                  <button
                    type="button"
                    onClick={handleRunHealthTest}
                    disabled={testState === 'running'}
                    aria-busy={testState === 'running'}
                    className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-3 bg-slate-900 hover:bg-slate-800 border border-emerald-500/40 text-emerald-200 text-sm font-semibold rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 transition-colors disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                  >
                    {testState === 'running' ? (
                      <Loader size={15} className="animate-spin text-emerald-400" />
                    ) : testState === 'dispatched' ? (
                      <CheckCircle size={15} className="text-emerald-400" />
                    ) : (
                      <Play size={15} className="text-emerald-400" />
                    )}
                    <span>
                      {testState === 'running'
                        ? 'Starting Test…'
                        : testState === 'dispatched'
                          ? 'Health Test Running!'
                          : 'Run 30-Second Test'}
                    </span>
                  </button>
                </div>
              )}

              {testState === 'dispatched' && (
                <div
                  role="status"
                  className="flex items-center justify-between gap-2 flex-wrap p-3 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-xs text-emerald-200"
                >
                  <span>
                    Health check started — GitHub Actions is verifying <code className="bg-slate-900/70 px-1 rounded">ffmpeg</code> and <code className="bg-slate-900/70 px-1 rounded">yt-dlp</code> in your repo now.
                  </span>
                  {repoUrl && (
                    <a
                      href={`${repoUrl}/actions`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-semibold text-white hover:text-emerald-200 underline underline-offset-2 shrink-0"
                    >
                      <span>Watch live run</span>
                      <ExternalLink size={12} />
                    </a>
                  )}
                </div>
              )}

              {testState === 'error' && testError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-300"
                >
                  <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
                  <span className="min-w-0 break-words">{testError}</span>
                </div>
              )}

              {/* Your Podcast RSS Feed + Quick Paste Guide */}
              {rssUrl && (
                <div
                  data-component="deploy-rss-card"
                  className="p-4 rounded-xl bg-slate-950/75 border border-slate-800 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                      <Rss size={14} className="text-amber-400 shrink-0" aria-hidden="true" />
                      <span className="text-xs font-semibold text-white">Your Podcast RSS Feed URL</span>
                    </div>
                    <button
                      type="button"
                      onClick={handleCopyRss}
                      className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-3 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-indigo-200 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                    >
                      {rssCopied ? <Check size={13} className="text-emerald-400" aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                      <span>{rssCopied ? 'Copied!' : 'Copy RSS Link'}</span>
                    </button>
                  </div>
                  <p className="text-xs font-mono text-slate-300 break-all bg-slate-900/90 border border-slate-800 rounded-lg px-3 py-2">
                    {rssUrl}
                  </p>
                  {rssCopyError && (
                    <p role="alert" className="text-[11px] text-rose-300 break-words">
                      {rssCopyError}
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowRssGuide(v => !v)}
                    aria-expanded={showRssGuide}
                    aria-controls="deploy-rss-guide"
                    className="inline-flex items-center gap-1 min-h-[40px] sm:min-h-0 py-1 sm:py-0 rounded text-[11px] font-medium text-indigo-300 hover:text-indigo-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                  >
                    <span>How to add this feed to YouTube Podcasts or Apple Podcasts</span>
                    <ChevronDown size={13} className={`transition-transform ${showRssGuide ? 'rotate-180' : ''}`} aria-hidden="true" />
                  </button>
                  {showRssGuide && (
                    <ol id="deploy-rss-guide" className="text-[11px] text-slate-300 space-y-1 list-decimal pl-4 pt-1 border-t border-slate-800/80 leading-relaxed">
                      <li>Archive your first Space in Command Center so the feed has at least 1 episode.</li>
                      <li>Open <strong className="text-white">YouTube Studio → Content → Podcasts → New Podcast → Submit RSS feed</strong> (or Apple Podcasts Connect).</li>
                      <li>Paste your copied RSS link — new archived Spaces sync automatically from then on.</li>
                    </ol>
                  )}
                </div>
              )}

              <div className="flex items-center gap-3 flex-wrap pt-1">
                {!parsedPublicListId && onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('features')}
                    className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-3 py-1.5 text-xs font-medium bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/35 text-indigo-200 rounded-lg transition-colors cursor-pointer"
                  >
                    <Radio size={13} /> Set up Hands-Free Auto-Watch
                  </button>
                )}
                {repoUrl && (
                  <a
                    href={repoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-3 py-1.5 text-xs font-medium bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-lg transition-colors"
                  >
                    <Github size={13} /> Open Repository
                  </a>
                )}
                {repoUrl && (
                  <a
                    href={`${repoUrl}/actions`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-3 py-1.5 text-xs font-medium bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-lg transition-colors"
                  >
                    <ExternalLink size={13} /> View Actions
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => { machineRef.current.send('RESET'); setSteps([]); setTestState('idle'); setTestError(''); }}
                  className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 py-1 sm:py-0 text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
                >
                  <RefreshCw size={12} /> Re-sync files
                </button>
              </div>

              {/* Optional extras collapsed cleanly via React state */}
              <div className="rounded-lg bg-slate-950/70 border border-slate-800 text-xs text-slate-300 overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowOptionalExtras(v => !v)}
                  aria-expanded={showOptionalExtras}
                  aria-controls="deploy-optional-extras"
                  className="w-full min-h-[44px] sm:min-h-0 flex items-center justify-between gap-2 px-3.5 py-2.5 text-left cursor-pointer select-none font-medium text-slate-200 hover:text-white hover:bg-slate-900/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400 transition-colors"
                >
                  <span>Optional extras: self-hosted Auto-Watch &amp; free AI transcription</span>
                  <ChevronDown size={14} className={`text-slate-400 transition-transform shrink-0 ${showOptionalExtras ? 'rotate-180' : ''}`} aria-hidden="true" />
                </button>
                {showOptionalExtras && (
                  <div id="deploy-optional-extras" className="px-3.5 pb-3.5 pt-2 space-y-2 text-slate-400 leading-relaxed border-t border-slate-800/80">
                    <p>
                      You can paste public recorded X Space links or upload audio files right away with no extra setup. Add these optional keys under your repo&apos;s{' '}
                      <strong className="text-slate-200">Settings → Secrets and variables → Actions</strong> only if you want:
                    </p>
                    <ul className="list-disc pl-4 space-y-1">
                      <li>
                        <strong className="text-slate-200">Locked accounts &amp; bot-check fallback:</strong> Public X Lists work with zero cookies, but you can optionally add{' '}
                        <code className="bg-slate-800 px-1 rounded text-indigo-300">X_AUTH_TOKEN</code> and{' '}
                        <code className="bg-slate-800 px-1 rounded text-indigo-300">X_CT0</code> to archive locked accounts or retry if X bot-checks anonymous datacenter IPs.
                      </li>
                      <li>
                        <strong className="text-slate-200">Automated AI transcripts:</strong> add a free Kaggle (<code className="bg-slate-800 px-1 rounded text-indigo-300">KAGGLE_USERNAME</code> &amp; <code className="bg-slate-800 px-1 rounded text-indigo-300">KAGGLE_KEY</code>) or Hugging Face (<code className="bg-slate-800 px-1 rounded text-indigo-300">HF_TOKEN</code>) token.
                      </li>
                    </ul>
                    {repoUrl && (
                      <a
                        href={`${repoUrl}/settings/secrets/actions`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 text-indigo-400 hover:text-indigo-300 font-medium pt-1"
                      >
                        <span>Open Repository Secrets on GitHub</span>
                        <ExternalLink size={12} />
                      </a>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Error recovery */}
          {deployState === 'error' && (
            <div className="space-y-3">
              <div role="alert" className="p-4 bg-rose-500/10 border border-rose-500/20 rounded-xl space-y-2.5">
                <p className="text-sm text-rose-400 font-semibold">
                  {permissionFixReason ? 'GitHub Repository Permission Needed' : 'Deployment failed'}
                </p>
                <p className="text-xs text-slate-300 leading-relaxed break-words">
                  {permissionFixReason || 'Fix the issue above, then use Resume to continue from where it stopped — completed steps will not be repeated.'}
                </p>
                {permissionFixUrl && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <a
                      href={permissionFixUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg transition-colors"
                    >
                      <Github size={14} />
                      <span>Approve {config.ownerName}/{config.repoName} on GitHub</span>
                      <ExternalLink size={12} />
                    </a>
                    {onNavigate && (
                      <button
                        type="button"
                        onClick={() => onNavigate('github')}
                        className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium rounded-lg transition-colors cursor-pointer"
                      >
                        Switch Repository
                      </button>
                    )}
                  </div>
                )}
              </div>
              <div className="flex flex-col sm:flex-row gap-3">
                {hasDoneSteps && (
                  <button
                    type="button"
                    onClick={resume}
                    className="flex-1 min-h-[44px] flex items-center justify-center gap-2 px-4 py-3 bg-indigo-600 hover:bg-indigo-500 text-white font-medium rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                  >
                    <SkipForward size={16} aria-hidden="true" />
                    Resume from failure
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => deploy()}
                  className={`min-h-[44px] flex items-center justify-center gap-2 px-4 py-3 bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer ${hasDoneSteps ? '' : 'flex-1'}`}
                >
                  <RefreshCw size={16} aria-hidden="true" />
                  Retry from scratch
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default DeployWizard;
