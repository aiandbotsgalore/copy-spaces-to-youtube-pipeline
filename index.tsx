import React from 'react';
import ReactDOM from 'react-dom/client';
import * as Sentry from '@sentry/react';
import './index.css';
import App from './App';
import {
  isChunkReloadInProgress,
  isStaleChunkError,
  tryReloadForStaleChunk,
} from './utils/chunkRecovery';

const EXTENSION_NOISE_MARKERS = [
  'FILE_ERROR_NO_SPACE',
  'ChromeMethodBFE',
  '.ldb',
  'globals-front.js',
  'content.js',
];

function isExtensionNoise(text: string): boolean {
  return EXTENSION_NOISE_MARKERS.some((marker) => text.includes(marker));
}

const sentryDsn = import.meta.env.VITE_SENTRY_DSN;
if (typeof window !== 'undefined' && sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT || (import.meta.env.MODE === 'public' ? 'production' : import.meta.env.MODE),
    release: import.meta.env.VITE_SENTRY_RELEASE || undefined,
    integrations: [
      Sentry.browserTracingIntegration(),
      Sentry.replayIntegration(),
    ],
    tracesSampleRate: Number(import.meta.env.VITE_SENTRY_TRACES_SAMPLE_RATE ?? (import.meta.env.MODE === 'public' ? 0.2 : 1.0)),
    replaysSessionSampleRate: 0.0,
    replaysOnErrorSampleRate: 1.0,
    beforeSend(event, hint) {
      const err = hint?.originalException;
      const msg =
        (err && typeof err === 'object' && 'message' in err ? String((err as { message?: unknown }).message) : '') ||
        event.exception?.values?.map((v) => v.value || '').join(' ') ||
        event.message ||
        '';
      if (msg && isExtensionNoise(msg)) return null;
      return event;
    },
  });
}

// Shield application from third-party browser extension storage/LevelDB failures
// and auto-recover once when a deploy replaces lazy-loaded chunk hashes mid-session.
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', () => {
    // Do NOT call event.preventDefault(): Vite resolves prevented lazy imports to
    // `undefined`, which crashes React.lazy with "Cannot read properties of undefined
    // (reading 'default')". Let the rejection propagate to PanelErrorBoundary /
    // OverlayErrorBoundary while the reload completes.
    tryReloadForStaleChunk();
  });

  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    const msg = (reason && (reason.message || reason.stack || String(reason))) || '';
    if (isExtensionNoise(msg)) {
      event.preventDefault();
      console.warn('[Extension Storage Handled] Suppressed third-party browser extension LevelDB storage rejection:', msg);
      return;
    }
    if (isChunkReloadInProgress() && isStaleChunkError(reason)) {
      event.preventDefault();
    }
  });

  window.addEventListener('error', (event: ErrorEvent) => {
    const filename = event.filename || '';
    const msg = event.message || '';
    if (isExtensionNoise(filename) || isExtensionNoise(msg)) {
      event.preventDefault();
      console.warn('[Extension Error Handled] Suppressed third-party browser extension runtime error:', msg);
    }
  });
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);