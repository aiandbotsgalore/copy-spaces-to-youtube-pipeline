import React, { useMemo, useState } from 'react';
import { Mic, Bell, BellOff, Clock, Zap, Info, Rocket, FolderGit2, Radio, Plus, X, KeyRound, ExternalLink, ChevronDown, CheckCircle2, List } from 'lucide-react';
import { EnhancedConfig } from '../types';
import { KillSwitchCard } from './KillSwitchCard';
import { isPublicDemoMode } from '../utils/demoMode';
import { shouldShowSelfHostGenerator } from '../utils/publicNav';
import { useOptionalCloudAuth } from '../contexts/AuthContext';
import { extractPublicListId } from '../utils/templates';

const VALID_X_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

interface Props {
  config: EnhancedConfig;
  onChange: (updates: Partial<EnhancedConfig>) => void;
  onNavigate?: (panel: string) => void;
}

interface ToggleRowProps {
  enabled: boolean;
  onToggle: () => void;
  icon: React.ReactNode;
  title: string;
  description: string;
  badge?: string;
  children?: React.ReactNode;
}

const ToggleRow: React.FC<ToggleRowProps> = ({ enabled, onToggle, icon, title, description, badge, children }) => (
  <div className={`p-5 rounded-xl border transition-colors ${enabled ? 'bg-indigo-500/5 border-indigo-500/30' : 'bg-slate-900 border-slate-800'}`}>
    <div className="flex items-start justify-between gap-4">
      <div className="flex items-start gap-3 flex-1 min-w-0">
        <div className={`p-2 rounded-lg mt-0.5 ${enabled ? 'bg-indigo-500/20 text-indigo-400' : 'bg-slate-800 text-slate-400'}`}>
          {icon}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1 flex-wrap">
            <span className="text-sm font-semibold text-white">{title}</span>
            {badge && (
              <span className="text-[11px] px-1.5 py-0.5 bg-amber-500/20 text-amber-400 rounded font-medium">{badge}</span>
            )}
          </div>
          <p className="text-xs text-slate-400 leading-relaxed">{description}</p>
        </div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={title}
        onClick={onToggle}
        className={`relative flex-shrink-0 w-10 h-5 rounded-full transition-colors cursor-pointer before:absolute before:-inset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 ${enabled ? 'bg-indigo-500' : 'bg-slate-700'}`}
      >
        <span className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${enabled ? 'translate-x-5' : 'translate-x-0'}`} />
      </button>
    </div>
    {enabled && children && <div className="mt-4 sm:ml-11 space-y-3">{children}</div>}
  </div>
);

const FeaturePanel: React.FC<Props> = ({ config, onChange, onNavigate }) => {
  const demoMode = useMemo(() => isPublicDemoMode(), []);
  const cloudAuth = useOptionalCloudAuth();
  const showSelfHostGenerator = shouldShowSelfHostGenerator(
    demoMode,
    Boolean(cloudAuth?.advancedGitHubEnabled),
    Boolean(config.githubToken),
  );
  const [handleInput, setHandleInput] = useState('');
  const [handleError, setHandleError] = useState('');
  const [showCookieGuide, setShowCookieGuide] = useState(false);

  const autoWatchEnabled = config.enableAutoWatch !== false;
  const watchedList = config.watchedHosts || [];
  const rawPublicList = (config.publicListId || '').trim();
  const parsedPublicListId = extractPublicListId(rawPublicList);
  const hasInvalidPublicList = rawPublicList.length > 0 && !parsedPublicListId;
  const owner = (config.ownerName || '').trim();
  const repo = (config.repoName || '').trim();

  const addWatchedHandle = () => {
    const clean = handleInput.trim().replace(/^@/, '');
    if (!clean) return;
    if (!VALID_X_HANDLE_RE.test(clean)) {
      setHandleError('Handles must be 1–15 letters, numbers, or underscores.');
      return;
    }
    setHandleError('');
    if (!watchedList.some(h => h.toLowerCase() === clean.toLowerCase())) {
      onChange({ watchedHosts: [...watchedList, clean] });
    }
    setHandleInput('');
  };

  const removeWatchedHandle = (target: string) => {
    onChange({
      watchedHosts: watchedList.filter(h => h.toLowerCase() !== target.toLowerCase()),
    });
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 md:p-12 pb-40 md:pb-28 max-w-3xl mx-auto w-full">
      <div className="mb-8 space-y-3">
        <div>
          <h2 className="text-2xl font-bold text-white mb-2">
            {demoMode ? 'Self-Host Features (GitHub Actions)' : 'Pipeline Features'}
          </h2>
          <p className="text-slate-400 text-sm">
            Toggle optional pipeline steps. Enabled features are automatically injected into the generated workflow files.
          </p>
        </div>
        {demoMode && !showSelfHostGenerator && (
          <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="text-xs text-slate-300 leading-relaxed">
              These toggles are only for the optional self-hosted GitHub Actions generator. SpacePipe Cloud handles transcription and Auto-Watch automatically.
            </p>
            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              {onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate('submit-space')}
                  className="min-h-[40px] sm:min-h-0 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                >
                  Open Ingest &amp; Auto-Watch
                </button>
              )}
              {cloudAuth && (
                <button
                  type="button"
                  onClick={() => cloudAuth.setAdvancedGitHubEnabled(true)}
                  className="min-h-[40px] sm:min-h-0 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                >
                  Enable Self-Host
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="space-y-4">
        {/* Ascension Copilot Safeguard Kill Switch (Local Studio Only) */}
        {!demoMode && <KillSwitchCard />}

        <ToggleRow
          enabled={config.enableTranscription}
          onToggle={() => onChange({ enableTranscription: !config.enableTranscription })}
          icon={<Mic size={16} />}
          title="Automated Neural Transcription"
          badge={config.enableTranscription ? 'Active' : undefined}
          description="Transcribe each archived Space with speaker diarization and word-level timestamps so every turn is searchable and synced to audio."
        >
          <div className="space-y-3">
            <div className="flex items-start gap-2 p-3 bg-indigo-500/10 border border-indigo-500/20 rounded-lg">
              <Info size={13} className="text-indigo-400 mt-0.5 flex-shrink-0" />
              <div className="space-y-1.5">
                <p className="text-xs text-indigo-300 font-medium">Automatic Transcription Active</p>
                <p className="text-[11px] text-slate-400">Audio is automatically transcribed with speaker labels and word-level timestamps.</p>
              </div>
            </div>
            <div className="flex items-start gap-2 p-3 bg-slate-800/60 border border-slate-700 rounded-lg">
              <Info size={13} className="text-slate-400 mt-0.5 flex-shrink-0" />
              <div className="text-[11px] text-slate-400 space-y-0.5">
                <p>Transcript format: <code className="text-slate-300">[00:00:01 - 00:00:06] Speaker: text here</code></p>
                {!demoMode && (
                  <p>Biometric matching: <code className="text-slate-300">ECAPA-TDNN voiceprints enabled</code></p>
                )}
                <p>Output assets: <code className="text-slate-300">.txt</code>, <code className="text-slate-300">.srt</code>, and <code className="text-slate-300">.json</code> attached to each GitHub Release.</p>
              </div>
            </div>
          </div>
        </ToggleRow>

        <ToggleRow
          enabled={autoWatchEnabled}
          onToggle={() => onChange({ enableAutoWatch: !autoWatchEnabled })}
          icon={<Radio size={16} />}
          title="Auto-Watch X Accounts"
          badge={
            autoWatchEnabled
              ? parsedPublicListId
                ? 'Zero-cookie List'
                : `${watchedList.length} watched`
              : undefined
          }
          description="Automatically spot newly finished X Spaces on a schedule and archive them without lifting a finger. Paste a Public X List link below for zero-cookie discovery."
        >
          <div className="space-y-4">
            {/* Public X List (Zero Cookies — Recommended) */}
            <div className="space-y-2 p-3.5 rounded-lg bg-slate-950/70 border border-indigo-500/25">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label
                  htmlFor="public-x-list-input"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-white"
                >
                  <List size={13} className="text-indigo-400" />
                  <span>Public X List Link or ID</span>
                </label>
                <span className="text-[11px] font-medium text-emerald-400">
                  Recommended · Zero X cookies
                </span>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Create one public X List with the hosts and regulars you want to archive, then paste its link here. SpacePipe checks it automatically without needing your X login.
              </p>
              <div className="flex items-center gap-2">
                <input
                  id="public-x-list-input"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={config.publicListId || ''}
                  onChange={e => onChange({ publicListId: e.target.value })}
                  placeholder="https://x.com/i/lists/1234567890123456789"
                  aria-invalid={hasInvalidPublicList}
                  aria-describedby={hasInvalidPublicList ? 'public-x-list-error' : undefined}
                  className={`flex-1 min-w-0 min-h-[44px] sm:min-h-0 bg-slate-900 border rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors ${
                    hasInvalidPublicList
                      ? 'border-rose-500/60 focus:border-rose-400 focus-visible:ring-rose-500/40'
                      : parsedPublicListId
                        ? 'border-emerald-500/50 focus:border-emerald-400 focus-visible:ring-emerald-500/40'
                        : 'border-slate-700 focus:border-indigo-500'
                  }`}
                />
                {rawPublicList && (
                  <button
                    type="button"
                    onClick={() => onChange({ publicListId: '' })}
                    aria-label="Clear Public X List"
                    className="min-h-[44px] sm:min-h-0 px-2.5 py-2 text-xs text-slate-400 hover:text-white bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer shrink-0"
                  >
                    Clear
                  </button>
                )}
              </div>
              {parsedPublicListId && (
                <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-emerald-400 pt-0.5">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <CheckCircle2 size={12} className="shrink-0" aria-hidden="true" />
                    <span>Watching List #{parsedPublicListId} with zero X cookies</span>
                  </span>
                  <a
                    href={`https://x.com/i/lists/${parsedPublicListId}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded text-indigo-400 hover:text-indigo-300 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                  >
                    <span>Open List on X</span>
                    <ExternalLink size={11} aria-hidden="true" />
                  </a>
                </div>
              )}
              {hasInvalidPublicList && (
                <p id="public-x-list-error" role="alert" className="text-[11px] text-rose-400 break-words">
                  Paste a full <code className="text-rose-300 break-all">https://x.com/i/lists/...</code> link or numeric List ID.
                </p>
              )}
            </div>

            {/* Check Schedule */}
            <div className="space-y-1.5" role="group" aria-label="Auto-watch check schedule">
              <span className="block text-xs font-medium text-slate-400">How often to check for new Spaces (UTC cron)</span>
              <div className="flex gap-2 flex-wrap">
                {[
                  { label: 'Every hour', value: '13 * * * *' },
                  { label: 'Every 2h', value: '13 */2 * * *' },
                  { label: 'Every 4h', value: '13 */4 * * *' },
                  { label: 'Every 6h', value: '13 */6 * * *' },
                ].map(p => (
                  <button
                    key={p.value}
                    type="button"
                    aria-pressed={(config.autoWatchCron || '13 * * * *') === p.value}
                    onClick={() => onChange({ autoWatchCron: p.value })}
                    className={`min-h-[40px] sm:min-h-0 px-2.5 py-1 text-[11px] rounded border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer ${
                      (config.autoWatchCron || '13 * * * *') === p.value
                        ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-300 font-semibold'
                        : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Watched Handles Manager */}
            <div className="space-y-2">
              <label htmlFor="watched-handle-input" className="block text-xs font-medium text-slate-400">
                Optional: Extra Individual X Handles <span className="text-slate-500 font-normal">(for locked accounts or handle fallback)</span>
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="watched-handle-input"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={handleInput}
                  onChange={e => { setHandleInput(e.target.value); if (handleError) setHandleError(''); }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      addWatchedHandle();
                    }
                  }}
                  placeholder="Enter @handle (e.g. elonmusk)"
                  aria-invalid={Boolean(handleError)}
                  aria-describedby={handleError ? 'watched-handle-error' : undefined}
                  className="flex-1 min-w-0 min-h-[44px] sm:min-h-0 bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
                />
                <button
                  type="button"
                  onClick={addWatchedHandle}
                  className="min-h-[44px] sm:min-h-0 shrink-0 inline-flex items-center gap-1 px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                >
                  <Plus size={13} aria-hidden="true" />
                  Add
                </button>
              </div>
              {handleError && <p id="watched-handle-error" role="alert" className="text-[11px] text-rose-400 break-words">{handleError}</p>}

              {watchedList.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {watchedList.map(handle => {
                    const cleanHandle = handle.replace(/^@/, '');
                    return (
                    <span
                      key={handle}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-950 border border-slate-700 text-xs font-mono text-indigo-200"
                    >
                      @{cleanHandle}
                      <button
                        type="button"
                        onClick={() => removeWatchedHandle(handle)}
                        aria-label={`Remove @${cleanHandle}`}
                        className="inline-flex items-center justify-center w-6 h-6 sm:w-4 sm:h-4 -mr-1 sm:mr-0 rounded text-slate-400 hover:text-rose-300 hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 cursor-pointer"
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    </span>
                    );
                  })}
                </div>
              ) : (
                <p className="text-[11px] text-slate-500">No accounts added yet. Add any X handle above, then deploy to GitHub.</p>
              )}
            </div>

            {/* X Login Cookies Guide */}
            <div className="rounded-lg bg-slate-950/70 border border-slate-800 overflow-hidden">
              <button
                type="button"
                aria-expanded={showCookieGuide}
                aria-controls="x-cookies-guide-panel"
                onClick={() => setShowCookieGuide(v => !v)}
                className="w-full min-h-[44px] sm:min-h-0 flex items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-indigo-300 hover:bg-slate-900/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400 transition-colors cursor-pointer"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <KeyRound size={13} className="text-indigo-400 shrink-0" aria-hidden="true" />
                  <span className="break-words">Optional: Add X_AUTH_TOKEN &amp; X_CT0 Secrets (for locked accounts only)</span>
                </span>
                <ChevronDown size={13} className={`shrink-0 transition-transform ${showCookieGuide ? 'rotate-180' : ''}`} aria-hidden="true" />
              </button>
              {showCookieGuide && (
                <div id="x-cookies-guide-panel" className="px-3 pb-3 pt-1 text-[11px] text-slate-400 space-y-1.5 border-t border-slate-800/80">
                  <p>Not needed if you use a Public X List above. Only add these if you want to scan locked/private accounts or enable direct per-handle timeline fallback:</p>
                  <ol className="list-decimal pl-4 space-y-1">
                    <li>Open <strong>x.com</strong> in your browser, press <strong>F12 → Application → Cookies → https://x.com</strong>.</li>
                    <li>Copy the values for <code className="text-indigo-300">auth_token</code> and <code className="text-indigo-300">ct0</code>.</li>
                    <li>In your GitHub repo, go to <strong>Settings → Secrets and variables → Actions</strong> and save them as <code className="text-indigo-300">X_AUTH_TOKEN</code> and <code className="text-indigo-300">X_CT0</code>.</li>
                  </ol>
                  {owner && repo && (
                    <a
                      href={`https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings/secrets/actions`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded text-indigo-400 hover:text-indigo-300 font-semibold hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 pt-1"
                    >
                      Open {owner}/{repo} Actions Secrets
                      <ExternalLink size={11} aria-hidden="true" />
                    </a>
                  )}
                </div>
              )}
            </div>
          </div>
        </ToggleRow>

        <ToggleRow
          enabled={config.enableSlackWebhook}
          onToggle={() => onChange({ enableSlackWebhook: !config.enableSlackWebhook })}
          icon={<Bell size={16} />}
          title="Slack Notifications"
          description="Post a message to a Slack channel whenever an episode is published or fails. Requires a Slack Incoming Webhook URL stored as a GitHub Secret."
        >
          <div className="space-y-2">
            <label htmlFor="slack-webhook-input" className="block text-xs font-medium text-slate-400">Preview Webhook URL</label>
            <input
              id="slack-webhook-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://hooks.slack.com/services/..."
              value={config.slackWebhookUrl}
              onChange={e => onChange({ slackWebhookUrl: e.target.value })}
              className="w-full min-h-[44px] sm:min-h-0 bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
            />
            <p className="text-[11px] text-slate-500">
              This is for your reference only. The actual value must be set as <code className="bg-slate-800 px-1 rounded text-slate-400">SLACK_WEBHOOK_URL</code> in your repo's Secrets.
            </p>
          </div>
        </ToggleRow>

        <ToggleRow
          enabled={config.enableDiscordWebhook}
          onToggle={() => onChange({ enableDiscordWebhook: !config.enableDiscordWebhook })}
          icon={<BellOff size={16} />}
          title="Discord Notifications"
          description="Post a message to a Discord channel whenever an episode is published or fails. Requires a Discord Webhook URL stored as a GitHub Secret."
        >
          <div className="space-y-2">
            <label htmlFor="discord-webhook-input" className="block text-xs font-medium text-slate-400">Preview Webhook URL</label>
            <input
              id="discord-webhook-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://discord.com/api/webhooks/..."
              value={config.discordWebhookUrl}
              onChange={e => onChange({ discordWebhookUrl: e.target.value })}
              className="w-full min-h-[44px] sm:min-h-0 bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
            />
            <p className="text-[11px] text-slate-500">
              Set as <code className="bg-slate-800 px-1 rounded text-slate-400">DISCORD_WEBHOOK_URL</code> in your repo's Secrets.
            </p>
          </div>
        </ToggleRow>

        <ToggleRow
          enabled={config.enableScheduledMonitoring}
          onToggle={() => onChange({ enableScheduledMonitoring: !config.enableScheduledMonitoring })}
          icon={<Clock size={16} />}
          title="Scheduled Batch Processing"
          description="Adds a monitor workflow that runs on a schedule and automatically promotes URLs from batch_queue.txt to the ingest pipeline one at a time."
        >
          <div className="space-y-2">
            <label htmlFor="scheduled-cron-input" className="block text-xs font-medium text-slate-400">Cron Schedule (UTC)</label>
            <input
              id="scheduled-cron-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="0 */2 * * *"
              value={config.scheduledCron}
              onChange={e => onChange({ scheduledCron: e.target.value })}
              className="w-full min-h-[44px] sm:min-h-0 bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-indigo-500 focus-visible:ring-2 focus-visible:ring-indigo-500/40 transition-colors"
            />
            <div className="flex gap-2 flex-wrap" role="group" aria-label="Scheduled batch cron presets">
              {[
                { label: 'Every 2h', value: '0 */2 * * *' },
                { label: 'Every 6h', value: '0 */6 * * *' },
                { label: 'Daily', value: '0 9 * * *' },
                { label: 'Hourly', value: '0 * * * *' },
              ].map(p => (
                <button
                  key={p.value}
                  type="button"
                  aria-pressed={config.scheduledCron === p.value}
                  onClick={() => onChange({ scheduledCron: p.value })}
                  className={`min-h-[40px] sm:min-h-0 px-2.5 py-1 text-[11px] rounded border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer ${
                    config.scheduledCron === p.value
                      ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-400'
                      : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-slate-300'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        </ToggleRow>

        <div className="p-4 bg-slate-900/50 border border-slate-800 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <Zap size={16} className="text-indigo-400 mt-0.5 flex-shrink-0" aria-hidden="true" />
            <p className="text-xs text-slate-400 leading-relaxed">
              Changes apply automatically when you push to GitHub or export a pipeline ZIP.
            </p>
          </div>
          {onNavigate && (
            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              <button
                type="button"
                onClick={() => onNavigate('deploy')}
                className="min-h-[40px] sm:min-h-0 flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
              >
                <Rocket size={13} aria-hidden="true" />
                Deploy to GitHub
              </button>
              {!demoMode && (
                <button
                  type="button"
                  onClick={() => onNavigate('file:.github/workflows/ingest.yml')}
                  className="min-h-[40px] sm:min-h-0 flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium rounded-lg border border-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 transition-colors cursor-pointer"
                >
                  <FolderGit2 size={13} aria-hidden="true" />
                  Preview YAML
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default FeaturePanel;
