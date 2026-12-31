import { afterEach, describe, expect, it, vi } from 'vitest';
import { onRequestGet as githubCallbackGet } from '../../functions/api/auth/github/callback';
import { onRequestPost as githubRefreshPost } from '../../functions/api/auth/github/refresh';

const ENV = {
  GITHUB_APP_CLIENT_ID: 'gh-client-id',
  GITHUB_APP_CLIENT_SECRET: 'gh-client-secret',
};

describe('GitHub auth callback & refresh hardening', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escapes >, U+2028, and U+2029, sets nosniff, and caps error length in handoff HTML', async () => {
    const longDesc = `bad><\u2028\u2029${'x'.repeat(300)}`;
    const url = `https://spacepipe.app/api/auth/github/callback?error_description=${encodeURIComponent(longDesc)}`;
    const res = await githubCallbackGet({
      request: new Request(url),
      env: ENV,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const html = await res.text();
    expect(html).toContain('\\u003c');
    expect(html).toContain('\\u003e');
    expect(html).toContain('\\u2028');
    expect(html).toContain('\\u2029');
    expect(html).not.toContain('\u2028');
    expect(html).not.toContain('\u2029');
    // Error string is truncated to 240 chars inside the JSON payload
    const match = html.match(/var data = (\{.*?\});/);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![1]) as { error?: string };
    expect(parsed.error?.length).toBe(240);
  });

  it('cancels unread body on non-200 token exchange and handles invalid JSON', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 503,
      body: { cancel: cancelSpy },
    } as unknown as Response);

    const req = new Request('https://spacepipe.app/api/auth/github/callback?code=abc&state=deadbeef', {
      headers: { Cookie: 'sp_gh_oauth_state=deadbeef' },
    });
    const res503 = await githubCallbackGet({ request: req, env: ENV });
    expect(res503.status).toBe(200);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(await res503.text()).toContain('HTTP 503');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } })
    );
    const resNull = await githubCallbackGet({ request: req, env: ENV });
    expect(await resNull.text()).toContain('invalid token response');
  });

  it('reports timeout cleanly when GitHub token exchange aborts', async () => {
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(abortErr);

    const req = new Request('https://spacepipe.app/api/auth/github/callback?code=abc&state=deadbeef', {
      headers: { Cookie: 'sp_gh_oauth_state=deadbeef' },
    });
    const res = await githubCallbackGet({ request: req, env: ENV });
    expect(await res.text()).toContain('timed out');
  });

  it('rejects malformed percent-encoded and oversized refresh cookies without calling GitHub', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const badCookieRes = await githubRefreshPost({
      request: new Request('https://spacepipe.app/api/auth/github/refresh', {
        method: 'POST',
        headers: { Origin: 'https://spacepipe.app', Cookie: 'sp_gh_refresh=%E0%A4%A' },
      }),
      env: ENV,
    });
    expect(badCookieRes.status).toBe(401);
    expect(badCookieRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const hugeCookieRes = await githubRefreshPost({
      request: new Request('https://spacepipe.app/api/auth/github/refresh', {
        method: 'POST',
        headers: { Origin: 'https://spacepipe.app', Cookie: `sp_gh_refresh=${'a'.repeat(1025)}` },
      }),
      env: ENV,
    });
    expect(hugeCookieRes.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('cancels unread body, rejects non-object JSON, and handles timeout in refresh', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 502,
      body: { cancel: cancelSpy },
    } as unknown as Response);

    const makeReq = () =>
      new Request('https://spacepipe.app/api/auth/github/refresh', {
        method: 'POST',
        headers: { Origin: 'https://spacepipe.app', Cookie: 'sp_gh_refresh=valid_tok' },
      });

    const res502 = await githubRefreshPost({ request: makeReq(), env: ENV });
    expect(res502.status).toBe(502);
    expect(res502.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
    );
    const resArr = await githubRefreshPost({ request: makeReq(), env: ENV });
    expect(resArr.status).toBe(502);
    expect((await resArr.json()) as { error: string }).toMatchObject({
      error: 'GitHub returned an invalid refresh response',
    });

    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(abortErr);
    const resTimeout = await githubRefreshPost({ request: makeReq(), env: ENV });
    expect(resTimeout.status).toBe(502);
    expect(((await resTimeout.json()) as { error: string }).error).toContain('timed out');
  });
});
