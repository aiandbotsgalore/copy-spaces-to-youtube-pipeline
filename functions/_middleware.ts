/**
 * Global Cloudflare Pages Functions middleware for Sentry error & trace capture.
 * Safely acts as a no-op when `SENTRY_DSN` is not configured in the environment.
 */
import * as Sentry from '@sentry/cloudflare';
import type { CloudEnv } from './_shared/cloudTypes';

interface MiddlewareContext {
  request: Request;
  env: CloudEnv;
  next: () => Promise<Response>;
  waitUntil: (promise: Promise<unknown>) => void;
  data: Record<string, unknown>;
}

const sentryHandler = Sentry.sentryPagesPlugin<CloudEnv>((context) => {
  const dsn = context.env.SENTRY_DSN?.trim() || '';
  return {
    dsn,
    enabled: Boolean(dsn),
    environment: context.env.SENTRY_ENVIRONMENT?.trim() || 'production',
    release: context.env.SENTRY_RELEASE?.trim() || undefined,
    tracesSampleRate: 0.2,
  };
}) as unknown as (context: MiddlewareContext) => Promise<Response>;

export const onRequest = async (context: MiddlewareContext): Promise<Response> => {
  if (!context.env?.SENTRY_DSN?.trim()) {
    return context.next();
  }
  return sentryHandler(context);
};
