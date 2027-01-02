import React, { Component } from 'react';
import * as Sentry from '@sentry/react';
import { AlertCircle } from 'lucide-react';
import { isChunkReloadInProgress, isStaleChunkError } from '../utils/chunkRecovery';

interface OverlayErrorBoundaryProps {
  children: React.ReactNode;
  name?: string;
  compactFallback?: boolean;
}

interface OverlayErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

export class OverlayErrorBoundary extends Component<
  OverlayErrorBoundaryProps,
  OverlayErrorBoundaryState
> {
  constructor(props: OverlayErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): OverlayErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    const overlayName = this.props.name || 'overlay';
    const staleChunk = isStaleChunkError(error);
    if (staleChunk && isChunkReloadInProgress()) {
      return;
    }
    console.error(`[OverlayErrorBoundary:${overlayName}]`, error, info);
    Sentry.captureException(error, {
      tags: {
        boundary: 'overlay',
        overlay: overlayName,
        stale_chunk: String(staleChunk),
      },
      extra: {
        componentStack: info.componentStack,
      },
    });
  }

  handleRetry = () => {
    if (isStaleChunkError(this.state.error)) {
      window.location.reload();
      return;
    }
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (this.state.hasError) {
      if (!this.props.compactFallback) return null;
      const staleChunk = isStaleChunkError(this.state.error);
      return (
        <div
          role="alert"
          className="p-2.5 rounded-xl bg-rose-950/50 border border-rose-500/30 text-[11px] text-rose-200 flex items-center justify-between gap-2"
        >
          <span className="flex items-center gap-1.5 truncate">
            <AlertCircle size={12} className="text-rose-400 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {staleChunk
                ? `Refresh to load updated ${this.props.name || 'widget'}`
                : `${this.props.name || 'Widget'} failed to load`}
            </span>
          </span>
          <button
            type="button"
            onClick={this.handleRetry}
            className="text-[11px] sm:text-[10px] font-semibold px-3 py-1.5 sm:px-2 sm:py-0.5 min-h-[36px] sm:min-h-0 rounded bg-rose-500/20 hover:bg-rose-500/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 shrink-0 cursor-pointer"
          >
            {staleChunk ? 'Refresh' : 'Retry'}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
