import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCookie } from '../../functions/_shared/cloudAuth';
import { onRequestPost as logoutPost } from '../../functions/api/auth/logout';
import { onRequestDelete as deleteAccount } from '../../functions/api/cloud/account';
import { onRequestGet as googleCallbackGet } from '../../functions/api/auth/google/callback';
import { proxyPublicReleaseStream } from '../../functions/api/fetch-asset';
import type { CloudEnv, PagesEventContext } from '../../functions/_shared/cloudTypes';

function makeContext(request: Request, env: Partial<CloudEnv>): PagesEventContext<CloudEnv> {
  return {
    request,
    env: env as CloudEnv,
    params: {},
    waitUntil: () => {},
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readCookie malformed encoding safety', () => {
  it('returns null instead of throwing URIError on malformed percent-encoding', () => {
    expect(readCookie('sp_session=%E0%A4%A', 'sp_session')).toBeNull();
    expect(readCookie('sp_session=%zz; other=1', 'sp_session')).toBeNull();
    expect(readCookie('sp_session=hello%20world', 'sp_session')).toBe('hello world');
  });
});

describe('CSRF origin checks on logout and account deletion', () => {
  it('rejects cross-origin POST /api/auth/logout with 403 and clears cookie on same-origin', async () => {
    const crossOriginRes = await logoutPost(
      makeContext(
        new Request('https://spacepipe.app/api/auth/logout', {
          method: 'POST',
          headers: { Origin: 'https://evil.example' },
        }),
        {}
      )
    );
    expect(crossOriginRes.status).toBe(403);

    const sameOriginRes = await logoutPost(
      makeContext(
        new Request('https://spacepipe.app/api/auth/logout', {
          method: 'POST',
          headers: {
            Origin: 'https://spacepipe.app',
            Cookie: 'sp_session=%E0%A4%A',
          },
        }),
        {}
      )
    );
    expect(sameOriginRes.status).toBe(200);
    expect(sameOriginRes.headers.get('Set-Cookie')).toContain('Max-Age=0');
  });

  it('rejects cross-origin DELETE /api/cloud/account with 403 before touching storage', async () => {
    const db = { prepare: vi.fn() };
    const r2 = { list: vi.fn(), delete: vi.fn() };
    const res = await deleteAccount(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/account', {
          method: 'DELETE',
          headers: { Origin: 'https://evil.example' },
        }),
        { CLOUD_DB: db as unknown as CloudEnv['CLOUD_DB'], CLOUD_R2: r2 as unknown as CloudEnv['CLOUD_R2'] }
      )
    );
    expect(res.status).toBe(403);
    expect(db.prepare).not.toHaveBeenCalled();
    expect(r2.list).not.toHaveBeenCalled();
  });

  it('stops R2 deletion loop if truncated is true without a cursor', async () => {
    const queries: string[] = [];
    const db = {
      prepare: (sql: string) => {
        queries.push(sql);
        return {
          bind: () => ({
            first: async () =>
              sql.includes('FROM sessions')
                ? {
                    id: 'u1',
                    email: 'u1@example.com',
                    email_verified: 1,
                    display_name: 'User',
                    avatar_url: '',
                    feed_slug: 'user-one',
                    podcast_title: 'Test',
                    podcast_description: 'Test',
                    podcast_author: 'User',
                    storage_bytes_used: 0,
                    storage_bytes_reserved: 0,
                    storage_quota_bytes: 1000,
                    status: 'active',
                    created_at: '2026-12-01T00:00:00Z',
                    last_login_at: new Date().toISOString(),
                  }
                : null,
            run: async () => ({ success: true, meta: { changes: 1 } }),
          }),
          first: async () => ({ cnt: 0, total: 0 }),
          run: async () => ({ success: true, meta: { changes: 1 } }),
        };
      },
    };
    const r2List = vi.fn(async () => ({ objects: [], truncated: true, cursor: undefined }));
    const res = await deleteAccount(
      makeContext(
        new Request('https://spacepipe.app/api/cloud/account', {
          method: 'DELETE',
          headers: {
            Origin: 'https://spacepipe.app',
            Cookie: `sp_session=${'a'.repeat(32)}`,
          },
        }),
        {
          CLOUD_DB: db as unknown as CloudEnv['CLOUD_DB'],
          CLOUD_R2: { list: r2List, delete: vi.fn() } as unknown as CloudEnv['CLOUD_R2'],
        }
      )
    );
    expect(res.status).toBe(200);
    // Once for `u/u1/` and once for legacy `users/u1/`
    expect(r2List).toHaveBeenCalledTimes(2);
    expect(queries.some(q => q.includes('DELETE FROM users'))).toBe(true);
  });
});

describe('GET /api/auth/google/callback resilience', () => {
  const oauthEnv = {
    GOOGLE_CLIENT_ID: 'client-id',
    GOOGLE_CLIENT_SECRET: 'client-secret',
  };

  function makeCallbackRequest(cookieValue: string): Request {
    return new Request('https://spacepipe.app/api/auth/google/callback?code=abc&state=st1', {
      headers: {
        Cookie: `sp_google_oauth=${encodeURIComponent(cookieValue)}`,
      },
    });
  }

  it('handles null JSON cookie without crashing and sets security headers', async () => {
    const db = { prepare: vi.fn() };
    const res = await googleCallbackGet(
      makeContext(makeCallbackRequest('null'), {
        ...oauthEnv,
        CLOUD_DB: db as unknown as CloudEnv['CLOUD_DB'],
      })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0');
    const html = await res.text();
    expect(html).toContain('Invalid or expired sign-in session');
  });

  it('catches upstream token fetch failures and userinfo network errors cleanly', async () => {
    const db = { prepare: vi.fn() };
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network down'));

    const tokenFailRes = await googleCallbackGet(
      makeContext(makeCallbackRequest(JSON.stringify({ state: 'st1', codeVerifier: 'ver1' })), {
        ...oauthEnv,
        CLOUD_DB: db as unknown as CloudEnv['CLOUD_DB'],
      })
    );
    expect(tokenFailRes.status).toBe(200);
    expect(await tokenFailRes.text()).toContain('Network error while completing Google sign-in.');

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'tok-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockRejectedValueOnce(new Error('userinfo timeout'));

    const userinfoFailRes = await googleCallbackGet(
      makeContext(makeCallbackRequest(JSON.stringify({ state: 'st1', codeVerifier: 'ver1' })), {
        ...oauthEnv,
        CLOUD_DB: db as unknown as CloudEnv['CLOUD_DB'],
      })
    );
    expect(userinfoFailRes.status).toBe(200);
    expect(await userinfoFailRes.text()).toContain('Network error while loading your Google profile.');
  });

  it('does not link OAuth identity or create a session when account flips to deleting mid-login', async () => {
    const executedSql: string[] = [];
    const db = {
      prepare: (sql: string) => {
        executedSql.push(sql);
        return {
          bind: () => ({
            first: async () => {
              if (sql.includes('FROM oauth_identities')) return null;
              if (sql.includes('FROM users WHERE email')) return { id: 'u-del', status: 'active' };
              return null;
            },
            run: async () => {
              if (sql.includes('UPDATE users SET email_verified = 1')) {
                return { success: true, meta: { changes: 0 } };
              }
              return { success: true, meta: { changes: 1 } };
            },
          }),
        };
      },
    };

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok-1' }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sub: 'google-sub-1',
            email: 'user@example.com',
            email_verified: true,
            name: 'User',
          }),
          { status: 200 }
        )
      );

    const res = await googleCallbackGet(
      makeContext(makeCallbackRequest(JSON.stringify({ state: 'st1', codeVerifier: 'ver1' })), {
        ...oauthEnv,
        CLOUD_DB: db as unknown as CloudEnv['CLOUD_DB'],
      })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('currently being deleted');
    expect(executedSql.some(q => q.includes('INSERT OR IGNORE INTO oauth_identities'))).toBe(false);
    expect(executedSql.some(q => q.includes('INSERT INTO sessions'))).toBe(false);
  });
});

describe('proxyPublicReleaseStream error and redirect safety', () => {
  const releaseUrl = 'https://github.com/org/repo/releases/download/v1/audio.m4a';

  it('returns 502 on upstream fetch failure and malformed Location redirect', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('dns failure'));
    const failRes = await proxyPublicReleaseStream(new Request('https://spacepipe.app/api/fetch-asset'), releaseUrl);
    expect(failRes.status).toBe(502);

    const cancel = vi.fn(async () => {});
    const redirectRes = new Response(null, {
      status: 302,
      headers: { Location: 'http://[::1' },
    });
    Object.defineProperty(redirectRes, 'body', { value: { cancel } });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(redirectRes);

    const badLocRes = await proxyPublicReleaseStream(new Request('https://spacepipe.app/api/fetch-asset'), releaseUrl);
    expect(badLocRes.status).toBe(502);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('sets X-Content-Type-Options: nosniff on streamed responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('audio-bytes', {
        status: 200,
        headers: { 'Content-Type': 'audio/mp4' },
      })
    );
    const okRes = await proxyPublicReleaseStream(new Request('https://spacepipe.app/api/fetch-asset'), releaseUrl);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});
