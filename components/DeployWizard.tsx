import React, { useState, useRef } from 'react';
import {
  Rocket, CheckCircle, XCircle, Loader, Github, ExternalLink,
  AlertCircle, RefreshCw, SkipForward, Settings
} from 'lucide-react';
import { EnhancedConfig, DeployStep } from '../types';
import { repoExists, createRepo, pushFile, enablePages, dataUrlToBase64, readDefaultBranchTextFile } from '../utils/github';
import { markDeployed } from '../utils/storage';
import {
  generateIngestYaml, generateIngestScript, generateReadme,
  generateQueueFile, generateTestAudioYaml, generateMonitorYaml,
  generateAutoDetectYaml, generateAutoDetectScript, generateWatchedHostsJson,
} from '../utils/templates';
import { createMachine } from '../utils/stateMachine';

interface Props {
  config: EnhancedConfig;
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
      {step.status === 'pending' && <span className="w-2 h-2 rounded-full bg-slate-700" />}
      {step.status === 'running' && <Loader size={16} className="text-indigo-400 animate-spin" />}
      {step.status === 'done' && <CheckCircle size={16} className="text-emerald-400" />}
      {step.status === 'error' && <XCircle size={16} className="text-rose-400" />}
    </div>
    <div className="flex-1 min-w-0">
      <span className={`text-sm ${
        step.status === 'running' ? 'text-white font-medium' :
        step.status === 'done' ? 'text-emerald-300' :
        step.status === 'error' ? 'text-rose-400' : 'text-slate-400'
      }`}>{step.label}</span>
      {step.message && (
        <p className={`text-xs mt-0.5 ${step.status === 'error' ? 'text-rose-400' : 'text-slate-400'}`}>
          {step.message}
        </p>
      )}
    </div>
  </div>
);

const DeployWizard: React.FC<Props> = ({ config, onNavigate }) => {
  const [steps, setSteps] = useState<DeployStep[]>([]);
  const [deployState, setDeployState] = useState<DeployState>('idle');
  const [repoUrl, setRepoUrl] = useState('');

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

  const isReady = config.githubToken && config.ownerName && config.repoName;

  const update = (setter: React.Dispatch<React.SetStateAction<DeployStep[]>>, id: string, updates: Partial<DeployStep>) => {
    setter(prev => prev.map(s => s.id === id ? { ...s, ...updates } : s));
  };

  /**
   * Main deploy function.
   * @param skipIds — set of step IDs already done (used for resume-after-error)
   */
  const deploy = async (skipIds: Set<string> = new Set()) => {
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

    const setter: React.Dispatch<React.SetStateAction<DeployStep[]>> = setSteps;
    const upd = (id: string, u: Partial<DeployStep>) => update(setter, id, u);
    const skip = (id: string) => skipIds.has(id);

    const { githubToken: token, ownerName: owner, repoName: repo } = config;
    const fullRepoUrl = `https://github.com/${owner}/${repo}`;
    let currentStepId = 'validate';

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
        setRepoUrl(fullRepoUrl);
        if (!exists) await new Promise(r => setTimeout(r, 2000));
      }

      // ── Step 3: Workflow files ────────────────────────────────────────
      if (!skip('workflow')) {
        currentStepId = 'workflow';
        upd('workflow', { status: 'running' });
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
          owner.toLowerCase() === 'aiandbotsgalore' &&
          repo.toLowerCase() === 'copy-spaces-to-youtube-pipeline';
        if (isOriginDemoRepo) {
          upd('autowatch', { status: 'done', message: 'Preserved existing production auto-watch config' });
        } else {
          await pushFile(token, owner, repo, '.github/workflows/auto_detect_spaces.yml', generateAutoDetectYaml(config), 'ci: add SpacePipe auto-watch X accounts workflow');
          await pushFile(token, owner, repo, 'scripts/auto_detect_spaces.mjs', generateAutoDetectScript(config), 'chore: add auto-detect Spaces scanner script');
          const existingWatched = await readDefaultBranchTextFile(token, owner, repo, 'config/watched_hosts.json').catch(() => null);
          if (!existingWatched) {
            await pushFile(token, owner, repo, 'config/watched_hosts.json', generateWatchedHostsJson(config), 'chore: initialize watched X accounts list');
          }
          upd('autowatch', { status: 'done', message: `Scheduled (${config.autoWatchCron || '13 * * * *'})` });
        }
      }

      // ── Step 9: Monitor workflow (conditional) ────────────────────────
      if (!skip('monitor') && freshSteps.find(s => s.id === 'monitor')) {
        currentStepId = 'monitor';
        upd('monitor', { status: 'running' });
        await pushFile(token, owner, repo, '.github/workflows/monitor.yml', generateMonitorYaml(config), 'ci: update batch queue monitor workflow');
        upd('monitor', { status: 'done' });
      }

      // ── Step 9: GitHub Pages ──────────────────────────────────────────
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
      machineRef.current.send('FINISH');
    } catch (e) {
      const err = e as Error & { stepId?: string };
      const failId = err.stepId || currentStepId;
      setSteps(prev => prev.map(s =>
        s.id === failId ? { ...s, status: 'error', message: err.message } :
        s.status === 'running' ? { ...s, status: 'error' } : s
      ));
      machineRef.current.send('FAIL');
    }
  };

  const resume = () => {
    const doneIds = new Set<string>(steps.filter(s => s.status === 'done').map(s => s.id));
    deploy(doneIds);
  };

  const hasDoneSteps = steps.some(s => s.status === 'done');

  return (
    <div
      data-component="deploy-wizard"
      data-state={deployState}
      className="h-full overflow-y-auto p-6 md:p-12 pb-24 max-w-2xl mx-auto w-full"
    >
      <div className="mb-8">
        <h2 className="text-2xl font-bold text-white mb-2">Deploy to GitHub</h2>
        <p className="text-slate-400 text-sm">
          Push all generated pipeline files directly to your GitHub repository. Re-running updates existing files in place.
        </p>
      </div>

      {!isReady ? (
        <div className="space-y-5">
          <div className="p-5 bg-slate-900 border border-slate-800 rounded-xl space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 bg-amber-500/10 border border-amber-500/30 rounded-xl shrink-0">
                <AlertCircle size={18} className="text-amber-400" />
              </div>
              <div>
                <p className="text-sm font-semibold text-white">Finish setup to unlock 1-click deploy</p>
                <p className="text-xs text-slate-400 mt-1">
                  Connect a GitHub token and confirm your target repository name so SpacePipe can create or update your pipeline automatically.
                </p>
              </div>
            </div>

            <div className="space-y-2 text-xs pt-1">
              <div className="flex items-center justify-between p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <span className="flex items-center gap-2 text-slate-300">
                  <CheckCircle size={14} className={config.githubToken ? 'text-emerald-400' : 'text-slate-600'} />
                  1. GitHub Personal Access Token
                </span>
                <span className={config.githubToken ? 'text-emerald-400 font-medium' : 'text-amber-400 font-medium'}>
                  {config.githubToken ? 'Connected' : 'Missing'}
                </span>
              </div>
              <div className="flex items-center justify-between p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <span className="flex items-center gap-2 text-slate-300">
                  <CheckCircle size={14} className={config.ownerName && config.repoName ? 'text-emerald-400' : 'text-slate-600'} />
                  2. Repository Target
                </span>
                <span className="text-slate-300 font-mono">
                  {config.ownerName && config.repoName ? `${config.ownerName}/${config.repoName}` : 'Not set'}
                </span>
              </div>
            </div>

            {onNavigate && (
              <div className="flex flex-wrap gap-2.5 pt-1">
                {!config.githubToken && (
                  <button
                    type="button"
                    onClick={() => onNavigate('github')}
                    className="flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg transition-colors cursor-pointer"
                  >
                    <Github size={14} />
                    Connect GitHub
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onNavigate('config')}
                  className="flex items-center gap-2 px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-lg border border-slate-700 transition-colors cursor-pointer"
                >
                  <Settings size={14} />
                  Open Configuration
                </button>
              </div>
            )}
          </div>

          {/* Preview of what gets deployed */}
          <div className="p-5 bg-slate-900/60 border border-slate-800/80 rounded-xl space-y-2.5">
            <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide">What 1-click deploy installs</p>
            <ul className="space-y-1.5 text-xs text-slate-400">
              <li>• <code className="text-slate-300">.github/workflows/ingest.yml</code> — downloads, transcribes, and publishes Spaces</li>
              <li>• <code className="text-slate-300">.github/workflows/auto_detect_spaces.yml</code> — watches chosen X accounts &amp; downloads new Spaces automatically</li>
              <li>• <code className="text-slate-300">config/watched_hosts.json</code> — your repo’s list of monitored X handles</li>
              <li>• <code className="text-slate-300">scripts/ingest.sh</code> &amp; <code className="text-slate-300">scripts/auto_detect_spaces.mjs</code> — download &amp; auto-scanner scripts</li>
              <li>• <code className="text-slate-300">README.md</code> &amp; GitHub Pages setup for your live RSS podcast feed</li>
            </ul>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Pre-flight summary */}
          {deployState === 'idle' && (
            <div className="p-5 bg-slate-900 border border-slate-800 rounded-xl space-y-4">
              <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide">What will be deployed</p>
              <div className="space-y-2 text-sm text-slate-400">
                <div className="flex justify-between"><span>Repository</span><span className="text-slate-300 font-mono text-xs">{config.ownerName}/{config.repoName}</span></div>
                <div className="flex justify-between"><span>Podcast</span><span className="text-slate-300 text-right truncate max-w-48">{config.podcastTitle}</span></div>
                <div className="flex justify-between"><span>Transcription</span><span className={config.enableTranscription ? 'text-emerald-400' : 'text-slate-500'}>{config.enableTranscription ? 'Enabled' : 'Disabled'}</span></div>
                <div className="flex justify-between"><span>Auto-Watch X Accounts</span><span className={config.enableAutoWatch !== false ? 'text-emerald-400' : 'text-slate-500'}>{config.enableAutoWatch !== false ? `Enabled (${config.autoWatchCron || '13 * * * *'})` : 'Disabled'}</span></div>
                <div className="flex justify-between"><span>Slack alerts</span><span className={config.enableSlackWebhook ? 'text-emerald-400' : 'text-slate-500'}>{config.enableSlackWebhook ? 'Enabled' : 'Disabled'}</span></div>
                <div className="flex justify-between"><span>Discord alerts</span><span className={config.enableDiscordWebhook ? 'text-emerald-400' : 'text-slate-500'}>{config.enableDiscordWebhook ? 'Enabled' : 'Disabled'}</span></div>
                <div className="flex justify-between"><span>Batch monitor</span><span className={config.enableScheduledMonitoring ? 'text-emerald-400' : 'text-slate-500'}>{config.enableScheduledMonitoring ? config.scheduledCron || 'Enabled' : 'Disabled'}</span></div>
                <div className="flex justify-between"><span>Queued URLs</span><span className="text-slate-300">{config.batchUrls?.filter(u => u.trim()).length || 0}</span></div>
                <div className="flex justify-between"><span>Artwork</span><span className={config.artworkDataUrl ? 'text-emerald-400' : 'text-slate-500'}>{config.artworkDataUrl ? 'Upload JPEG' : config.imageUrl ? 'URL (not uploaded)' : 'None'}</span></div>
              </div>
              <button
                onClick={() => deploy()}
                className="w-full flex items-center justify-center gap-2 px-4 py-3 bg-indigo-600 hover:bg-indigo-500 text-white font-semibold rounded-lg shadow-lg transition-all active:scale-95"
              >
                <Rocket size={18} />
                Deploy Pipeline
              </button>
            </div>
          )}

          {/* Steps progress */}
          {steps.length > 0 && (
            <div className="space-y-2">
              {steps.map(step => <StepRow key={step.id} step={step} />)}
            </div>
          )}

          {/* Success */}
          {deployState === 'done' && (
            <div className="p-5 bg-emerald-500/10 border border-emerald-500/30 rounded-xl space-y-3">
              <div className="flex items-center gap-2">
                <CheckCircle size={20} className="text-emerald-400" />
                <span className="text-base font-semibold text-emerald-400">Deployment complete!</span>
              </div>
              <p className="text-sm text-slate-400">
                All pipeline files have been pushed. The ingest workflow triggers when you add a URL to{' '}
                <code className="bg-slate-800 px-1 rounded text-slate-300">space_queue.txt</code> or run it manually.
              </p>
              <div className="flex gap-2 flex-wrap">
                {repoUrl && (
                  <a href={repoUrl} target="_blank" rel="noopener noreferrer"
                    className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition-colors">
                    <Github size={13} /> Open Repository
                  </a>
                )}
                {repoUrl && (
                  <a href={`${repoUrl}/actions`} target="_blank" rel="noopener noreferrer"
                    className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition-colors">
                    <ExternalLink size={13} /> View Actions
                  </a>
                )}
                {repoUrl && config.enableAutoWatch !== false && (
                  <a href={`${repoUrl}/settings/secrets/actions`} target="_blank" rel="noopener noreferrer"
                    className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg transition-colors">
                    <ExternalLink size={13} /> Add X Cookies (Secrets)
                  </a>
                )}
              </div>
              {config.enableAutoWatch !== false && (
                <div className="p-3 bg-slate-950/70 border border-slate-800 rounded-lg text-xs text-slate-300 space-y-1">
                  <p className="font-semibold text-white">One last step for automatic X Space watching:</p>
                  <p className="text-slate-400">
                    Open your repo’s <strong>Settings → Secrets and variables → Actions</strong> and add two secrets from your X session cookies:{' '}
                    <code className="bg-slate-800 px-1 rounded text-indigo-300">X_AUTH_TOKEN</code> and{' '}
                    <code className="bg-slate-800 px-1 rounded text-indigo-300">X_CT0</code>. Then manage your watched accounts anytime under <strong>Ingest</strong> or <strong>Feature Toggles</strong>.
                  </p>
                </div>
              )}
              <div className="flex items-center gap-4">
                <button
                  onClick={() => { machineRef.current.send('RESET'); setSteps([]); }}
                  className="flex items-center gap-2 text-xs text-slate-400 hover:text-slate-300 transition-colors"
                >
                  <RefreshCw size={12} /> Deploy / Sync again
                </button>
              </div>
            </div>
          )}

          {/* Error recovery */}
          {deployState === 'error' && (
            <div className="space-y-3">
              <div className="p-4 bg-rose-500/10 border border-rose-500/20 rounded-xl">
                <p className="text-sm text-rose-400 font-medium mb-1">Deployment failed</p>
                <p className="text-xs text-slate-400">
                  Fix the issue above, then use Resume to continue from where it stopped — completed steps will not be repeated.
                </p>
              </div>
              <div className="flex gap-3">
                {hasDoneSteps && (
                  <button
                    onClick={resume}
                    className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-indigo-600 hover:bg-indigo-500 text-white font-medium rounded-lg transition-colors"
                  >
                    <SkipForward size={16} />
                    Resume from failure
                  </button>
                )}
                <button
                  onClick={() => deploy()}
                  className={`flex items-center justify-center gap-2 px-4 py-3 bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium rounded-lg transition-colors ${hasDoneSteps ? '' : 'flex-1'}`}
                >
                  <RefreshCw size={16} />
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
