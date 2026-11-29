// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
import { describe, expect, it } from 'vitest';
import {
  createAuth,
  pkceChallenge,
  safeReturnPath,
  userIdOf,
  type CsrfCheck,
  type Fetch,
  type Session
} from '#bff/auth.ts';
import {
  accessTokenFor,
  fakeCookieJar,
  fakeScheduler,
  manualClock,
  recordingLogger,
  type FakeCookieJar
} from '../../../../support/fakes.ts';

const IDP = 'https://idp.example';
const REDIRECT_URI = 'https://app.example/auth/callback';
const POST_LOGOUT_URI = 'https://app.example/signed-out';
const NOW = new Date('2026-10-28T12:00:00Z');
const ACCESS = accessTokenFor('user-1');
const OLD_ACCESS = accessTokenFor('user-1', 'old');
const NEW_ACCESS = accessTokenFor('user-1', 'new');
const ID_TOKEN = accessTokenFor('user-1', 'id-1');
const NEW_ID_TOKEN = accessTokenFor('user-1', 'id-2');
const BASE64URL_ID = /^[A-Za-z0-9_-]{43}$/;
const IP_HEADER = 'X-End-User-IP';
const CLIENT_ID = 'orders-web';
const SCOPE = 'openid offline_access orders-api';
const LOGIN_IP = '203.0.113.7';
const NEW_IP = '198.51.100.9';
const LIFETIME_MS = 7 * 24 * 3_600_000;

// ---------- A fake identity provider: a fetch that records each call and answers it ----------

type IdpCall = {
  readonly path: string;
  readonly form: URLSearchParams;
  readonly ip: string | null;
};

function fakeIdentityProvider(answer: (call: IdpCall) => Promise<Response>) {
  const calls: IdpCall[] = [];
  const fetch: Fetch = (url, init) => {
    const call = {
      path: new URL(url).pathname,
      form: new URLSearchParams(String(init.body)),
      ip: new Headers(init.headers).get(IP_HEADER)
    };
    calls.push(call);
    return answer(call);
  };
  return { fetch, calls };
}

// Like kr-identity with `openid` in the scope: a token answer carries an id_token.
const tokens = (accessToken: string, refreshToken: string, idToken?: string) => () =>
  Promise.resolve(
    Response.json({
      access_token: accessToken,
      refresh_token: refreshToken,
      id_token: idToken,
      expires_in: 300
    })
  );
const issued = tokens(ACCESS, 'refresh-1', ID_TOKEN);
const rotates = tokens(NEW_ACCESS, 'refresh-2', NEW_ID_TOKEN);
const rejects = () => Promise.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
const down = () => Promise.reject(new TypeError('fetch failed'));

// Like the real provider: refresh-1 works once, then it has been rotated.
function rotatesOnce() {
  let used = false;
  return () => {
    if (used) return rejects();
    used = true;
    return rotates();
  };
}

function setup(
  answer: (call: IdpCall) => Promise<Response>,
  sessions = new Map<string, Session>(),
  clientSecret = ''
) {
  const identityProvider = fakeIdentityProvider(answer);
  const clock = manualClock(NOW);
  const logger = recordingLogger();
  const scheduler = fakeScheduler(clock);
  const auth = createAuth({
    identityProvider: { authority: IDP, clientId: CLIENT_ID, scope: SCOPE, clientSecret },
    redirectUri: REDIRECT_URI,
    postLogoutRedirectUri: POST_LOGOUT_URI,
    clientIpHeader: IP_HEADER,
    sessionLifetimeMs: LIFETIME_MS,
    fetch: identityProvider.fetch,
    now: clock.now,
    schedule: scheduler.schedule,
    logger,
    sessions
  });
  return { auth, identityProvider, clock, logger, sessions, scheduler };
}

// Starts a sign-in and returns the state the provider would echo back.
function startSignIn(
  auth: ReturnType<typeof setup>['auth'],
  cookies: FakeCookieJar,
  returnUrl: string | null = null
): string {
  return new URL(auth.startSignIn(cookies, returnUrl)).searchParams.get('state') ?? '';
}

// One stored session, `session-1` from LOGIN_IP, whose access token expires `msLeft` after NOW.
function sessionExpiringIn(
  msLeft: number,
  refreshToken: string | null = 'refresh-1',
  idToken: string | null = ID_TOKEN
): Map<string, Session> {
  return new Map([
    [
      'session-1',
      {
        accessToken: OLD_ACCESS,
        refreshToken,
        idToken,
        expiresAt: NOW.getTime() + msLeft,
        loginIp: LOGIN_IP,
        endsAt: NOW.getTime() + LIFETIME_MS
      }
    ]
  ]);
}

const signedIn = () => fakeCookieJar({ bff_session: 'session-1' });

describe('auth sign-in', () => {
  it('sends the browser to the provider with a state and an S256 challenge, behind a random id cookie', () => {
    // Arrange
    const { auth } = setup(issued);
    const cookies = fakeCookieJar();

    // Act
    const location = new URL(auth.startSignIn(cookies, null));

    // Assert
    expect(location.origin + location.pathname).toBe(`${IDP}/authorize`);
    expect(location.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(location.searchParams.get('scope')).toBe(SCOPE);
    expect(location.searchParams.get('response_type')).toBe('code');
    expect(location.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    const state = location.searchParams.get('state') ?? '';
    expect(state).not.toBe('');
    const id = cookies.get('bff_signin') ?? '';
    expect(id).toMatch(BASE64URL_ID);
    expect(id).not.toContain(state);
    expect(cookies.options.get('bff_signin')).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/auth/callback',
      maxAge: 600
    });
  });

  it('exchanges the code with the redirect uri and the verifier of the challenge it sent', async () => {
    // Arrange
    const { auth, identityProvider } = setup(issued);
    const cookies = fakeCookieJar();
    const location = new URL(auth.startSignIn(cookies, null));

    // Act
    await auth.completeSignIn(
      cookies,
      { code: 'good-code', state: location.searchParams.get('state') },
      LOGIN_IP,
      't-1'
    );

    // Assert
    const form = identityProvider.calls[0]?.form;
    expect(identityProvider.calls[0]?.path).toBe('/oauth/token');
    expect(form?.get('client_id')).toBe(CLIENT_ID); // a public client names itself
    expect(form?.has('client_secret')).toBe(false);
    expect(form?.get('grant_type')).toBe('authorization_code');
    expect(form?.get('code')).toBe('good-code');
    expect(form?.get('redirect_uri')).toBe(REDIRECT_URI);
    const verifier = form?.get('code_verifier') ?? '';
    expect(verifier).toMatch(BASE64URL_ID);
    expect(pkceChallenge(verifier)).toBe(location.searchParams.get('code_challenge'));
    expect(identityProvider.calls[0]?.ip).toBe(LOGIN_IP);
  });

  it('stores the tokens on the server and sets only a random session id cookie, HttpOnly + Secure + SameSite', async () => {
    // Arrange
    const { auth, logger, sessions } = setup(issued);
    const cookies = fakeCookieJar();
    const state = startSignIn(auth, cookies);

    // Act
    const outcome = await auth.completeSignIn(cookies, { code: 'good-code', state }, LOGIN_IP, 'trace-1');

    // Assert
    expect(outcome).toEqual({ kind: 'signed-in', returnPath: '/' });
    const id = cookies.get('bff_session') ?? '';
    expect(id).toMatch(BASE64URL_ID);
    expect(sessions.get(id)).toEqual({
      accessToken: ACCESS,
      refreshToken: 'refresh-1',
      idToken: ID_TOKEN,
      expiresAt: NOW.getTime() + 300_000,
      loginIp: LOGIN_IP,
      endsAt: NOW.getTime() + LIFETIME_MS
    });
    expect(cookies.options.get('bff_session')).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      maxAge: LIFETIME_MS / 1000
    });
    const cookieValues = [...cookies.values.values()].join(' ');
    expect(cookieValues).not.toContain(ACCESS);
    expect(cookieValues).not.toContain('refresh-1');
    expect(cookieValues).not.toContain(ID_TOKEN);
    expect(cookies.get('bff_signin')).toBeUndefined();
    expect(logger.find('signin.ok')?.fields).toEqual({ userId: 'user-1', traceId: 'trace-1' });
    expect(logger.serialized()).not.toContain(ID_TOKEN);
  });

  it('comes back to the return path it kept on the server, not in a cookie or the state', async () => {
    // Arrange
    const { auth } = setup(issued);
    const cookies = fakeCookieJar();
    const state = startSignIn(auth, cookies, '/orders/42?tab=fills');

    // Act
    const outcome = await auth.completeSignIn(cookies, { code: 'good-code', state }, LOGIN_IP, 'trace-1');

    // Assert
    expect(outcome).toEqual({ kind: 'signed-in', returnPath: '/orders/42?tab=fills' });
    expect(state).not.toContain('orders');
    expect([...cookies.values.values()].join(' ')).not.toContain('orders');
  });

  it('comes back to / when the return url is not a path on this site', async () => {
    // Arrange
    const { auth } = setup(issued);
    const cookies = fakeCookieJar();
    const state = startSignIn(auth, cookies, '//evil.example/orders');

    // Act
    const outcome = await auth.completeSignIn(cookies, { code: 'good-code', state }, LOGIN_IP, 'trace-1');

    // Assert
    expect(outcome).toEqual({ kind: 'signed-in', returnPath: '/' });
  });

  it('stores nothing, sets no session cookie and logs invalid_code when the provider rejects the code', async () => {
    // Arrange
    const { auth, logger, sessions } = setup(rejects);
    const cookies = fakeCookieJar();
    const state = startSignIn(auth, cookies);

    // Act
    const outcome = await auth.completeSignIn(cookies, { code: 'bad-code', state }, LOGIN_IP, 'trace-1');

    // Assert
    expect(outcome).toEqual({ kind: 'failed' });
    expect(cookies.get('bff_session')).toBeUndefined();
    expect(sessions.size).toBe(0);
    expect(logger.find('signin.failed')).toEqual({
      level: 'warn',
      event: 'signin.failed',
      fields: { reason: 'invalid_code', traceId: 'trace-1' }
    });
    expect(logger.serialized()).not.toContain('bad-code');
  });

  it.each([
    ['the state does not match', 'other-state', 'invalid_state'],
    ['the code is missing', null, 'invalid_code']
  ])('refuses without calling the provider when %s', async (_, override, reason) => {
    // Arrange
    const { auth, identityProvider, logger } = setup(issued);
    const cookies = fakeCookieJar();
    const state = startSignIn(auth, cookies);
    const callback = override === null ? { code: null, state } : { code: 'good-code', state: override };

    // Act
    const outcome = await auth.completeSignIn(cookies, callback, LOGIN_IP, 'trace-1');

    // Assert
    expect(outcome).toEqual({ kind: 'failed' });
    expect(identityProvider.calls).toEqual([]);
    expect(logger.find('signin.failed')?.fields.reason).toBe(reason);
  });

  it.each([
    ['the sign-in cookie is gone', undefined],
    ['the sign-in id is unknown', 'garbage']
  ])('logs expired when %s', async (_, signInId) => {
    // Arrange
    const { auth, identityProvider, logger } = setup(issued);
    const cookies = fakeCookieJar(signInId === undefined ? {} : { bff_signin: signInId });

    // Act
    const outcome = await auth.completeSignIn(
      cookies,
      { code: 'good-code', state: 's' },
      LOGIN_IP,
      'trace-1'
    );

    // Assert
    expect(outcome).toEqual({ kind: 'failed' });
    expect(identityProvider.calls).toEqual([]);
    expect(logger.find('signin.failed')?.fields.reason).toBe('expired');
  });

  it('logs expired when the callback comes after the sign-in cookie lifetime (600 s)', async () => {
    // Arrange
    const { auth, clock, logger } = setup(issued);
    const cookies = fakeCookieJar();
    const state = startSignIn(auth, cookies);
    clock.advance(600_001);

    // Act
    const outcome = await auth.completeSignIn(cookies, { code: 'good-code', state }, LOGIN_IP, 'trace-1');

    // Assert
    expect(outcome).toEqual({ kind: 'failed' });
    expect(logger.find('signin.failed')?.fields.reason).toBe('expired');
  });

  it('accepts one callback per sign-in attempt', async () => {
    // Arrange
    const { auth, logger } = setup(issued);
    const cookies = fakeCookieJar();
    const state = startSignIn(auth, cookies);
    const replay = fakeCookieJar({ bff_signin: cookies.get('bff_signin') ?? '' });
    await auth.completeSignIn(cookies, { code: 'good-code', state }, LOGIN_IP, 't-1');

    // Act
    const outcome = await auth.completeSignIn(replay, { code: 'good-code', state }, LOGIN_IP, 't-2');

    // Assert
    expect(outcome).toEqual({ kind: 'failed' });
    expect(logger.find('signin.failed')?.fields).toEqual({ reason: 'expired', traceId: 't-2' });
  });

  it('logs idp.unavailable and idp_down when the provider is down', async () => {
    // Arrange
    const { auth, logger } = setup(down);
    const cookies = fakeCookieJar();
    const state = startSignIn(auth, cookies);

    // Act
    const outcome = await auth.completeSignIn(cookies, { code: 'good-code', state }, LOGIN_IP, 'trace-1');

    // Assert
    expect(outcome).toEqual({ kind: 'failed' });
    expect(logger.find('idp.unavailable')).toEqual({
      level: 'error',
      event: 'idp.unavailable',
      fields: { during: 'signin', traceId: 'trace-1' }
    });
    expect(logger.find('signin.failed')?.fields.reason).toBe('idp_down');
  });
});

describe('auth session', () => {
  it('uses the stored token without renewing while it has not expired', async () => {
    // Arrange
    const { auth, identityProvider } = setup(rotates, sessionExpiringIn(1));

    // Act
    const lookup = await auth.currentSession(signedIn(), LOGIN_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'active', accessToken: OLD_ACCESS, userId: 'user-1' });
    expect(identityProvider.calls).toEqual([]);
  });

  it('renews once it has expired: the stored tokens rotate, the cookie keeps the same id', async () => {
    // Arrange
    const { auth, identityProvider, logger, sessions } = setup(rotates, sessionExpiringIn(0));
    const cookies = signedIn();

    // Act
    const lookup = await auth.currentSession(cookies, LOGIN_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'active', accessToken: NEW_ACCESS, userId: 'user-1' });
    expect(identityProvider.calls[0]?.form.get('grant_type')).toBe('refresh_token');
    expect(identityProvider.calls[0]?.form.get('refresh_token')).toBe('refresh-1');
    expect(sessions.get('session-1')).toEqual({
      accessToken: NEW_ACCESS,
      refreshToken: 'refresh-2',
      idToken: NEW_ID_TOKEN,
      expiresAt: NOW.getTime() + 300_000,
      loginIp: LOGIN_IP,
      endsAt: NOW.getTime() + LIFETIME_MS
    });
    expect(identityProvider.calls[0]?.ip).toBe(LOGIN_IP);
    expect(cookies.get('bff_session')).toBe('session-1');
    expect(cookies.options.size).toBe(0);
    expect(logger.find('refresh.ok')).toEqual({
      level: 'info',
      event: 'refresh.ok',
      fields: { userId: 'user-1', traceId: 'trace-1' }
    });
  });

  it('keeps the current id_token when the renewal answer has none', async () => {
    // Arrange
    const { auth, sessions } = setup(tokens(NEW_ACCESS, 'refresh-2'), sessionExpiringIn(0));

    // Act
    await auth.currentSession(signedIn(), LOGIN_IP, 'trace-1');

    // Assert
    expect(sessions.get('session-1')?.idToken).toBe(ID_TOKEN);
  });

  it('deletes the session, clears the cookie and reports no session when the renewal is rejected', async () => {
    // Arrange
    const { auth, logger, sessions } = setup(rejects, sessionExpiringIn(0));
    const cookies = signedIn();

    // Act
    const lookup = await auth.currentSession(cookies, LOGIN_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'none' });
    expect(sessions.has('session-1')).toBe(false);
    expect(cookies.get('bff_session')).toBeUndefined();
    expect(logger.find('refresh.failed')).toEqual({
      level: 'warn',
      event: 'refresh.failed',
      fields: { reason: 'revoked', userId: 'user-1', traceId: 'trace-1' }
    });
  });

  it('renews only once for two requests that arrive together', async () => {
    // Arrange
    const { auth, identityProvider } = setup(rotates, sessionExpiringIn(0));

    // Act
    const lookups = await Promise.all([
      auth.currentSession(signedIn(), LOGIN_IP, 't-1'),
      auth.currentSession(signedIn(), LOGIN_IP, 't-2')
    ]);

    // Assert
    expect(identityProvider.calls).toHaveLength(1);
    expect(lookups.map((l) => (l.kind === 'active' ? l.accessToken : l.kind))).toEqual([
      NEW_ACCESS,
      NEW_ACCESS
    ]);
  });

  it('gives the renewed session to a later request with the same cookie, without renewing again', async () => {
    // Arrange
    const { auth, identityProvider, clock } = setup(rotatesOnce(), sessionExpiringIn(0));
    await auth.currentSession(signedIn(), LOGIN_IP, 't-1');
    clock.advance(60_000);

    // Act
    const lookup = await auth.currentSession(signedIn(), LOGIN_IP, 't-2');

    // Assert
    expect(lookup).toEqual({ kind: 'active', accessToken: NEW_ACCESS, userId: 'user-1' });
    expect(identityProvider.calls).toHaveLength(1);
  });

  it('keeps the session and reports unavailable when the provider is down', async () => {
    // Arrange
    const { auth, logger, sessions } = setup(down, sessionExpiringIn(0));
    const cookies = signedIn();

    // Act
    const lookup = await auth.currentSession(cookies, LOGIN_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'unavailable' });
    expect(sessions.get('session-1')?.refreshToken).toBe('refresh-1');
    expect(cookies.get('bff_session')).toBe('session-1');
    expect(logger.find('idp.unavailable')?.level).toBe('error');
    expect(logger.find('refresh.failed')?.fields.reason).toBe('idp_down');
  });

  it.each([
    ['no cookie', fakeCookieJar()],
    ['an unknown session id', fakeCookieJar({ bff_session: 'garbage' })]
  ])('reports no session for %s', async (_, cookies) => {
    // Arrange
    const { auth, identityProvider } = setup(rotates, sessionExpiringIn(0));

    // Act
    const lookup = await auth.currentSession(cookies, LOGIN_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'none' });
    expect(identityProvider.calls).toEqual([]);
  });

  it.each([
    ['400', 400, { error: 'invalid_grant' }, 'none'],
    ['499', 499, { error: 'invalid_grant' }, 'unavailable'],
    ['500', 500, {}, 'unavailable'],
    ['503', 503, {}, 'unavailable'],
    ['200 without access_token', 200, { refresh_token: 'refresh-2', expires_in: 300 }, 'unavailable'],
    [
      '200 without refresh_token (the current one stays)',
      200,
      { access_token: NEW_ACCESS, expires_in: 300 },
      'active'
    ],
    [
      '200 with a number refresh_token',
      200,
      { access_token: NEW_ACCESS, refresh_token: 7, expires_in: 300 },
      'unavailable'
    ],
    [
      '200 with a number id_token',
      200,
      { access_token: NEW_ACCESS, refresh_token: 'refresh-2', id_token: 7, expires_in: 300 },
      'unavailable'
    ],
    [
      '200 with a text expires_in',
      200,
      { access_token: NEW_ACCESS, refresh_token: 'r', expires_in: '300' },
      'unavailable'
    ]
  ])('treats a token answer %s as %s', async (_, status, body, kind) => {
    // Arrange
    const { auth } = setup(() => Promise.resolve(Response.json(body, { status })), sessionExpiringIn(0));

    // Act
    const lookup = await auth.currentSession(signedIn(), LOGIN_IP, 'trace-1');

    // Assert
    expect(lookup.kind).toBe(kind);
  });
});

describe('auth as a confidential client', () => {
  it('sends the client id and secret in the form (kr-identity reads them there)', async () => {
    // Arrange
    const { auth, identityProvider } = setup(rotates, sessionExpiringIn(0), 's3cr:et');

    // Act
    await auth.currentSession(signedIn(), LOGIN_IP, 'trace-1');

    // Assert
    const call = identityProvider.calls[0];
    expect(call?.form.get('client_id')).toBe(CLIENT_ID);
    expect(call?.form.get('client_secret')).toBe('s3cr:et');
  });

  it.each([
    ['401 invalid_client', 401],
    ['429', 429]
  ])("a refresh answered %s keeps the session (not the user's fault): unavailable", async (_, status) => {
    // Arrange
    const { auth, sessions } = setup(
      () => Promise.resolve(Response.json({ error: 'x' }, { status })),
      sessionExpiringIn(0)
    );

    // Act
    const lookup = await auth.currentSession(signedIn(), LOGIN_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'unavailable' });
    expect(sessions.has('session-1')).toBe(true);
  });
});

describe('auth session from another IP: the provider decides, through a refresh with that IP', () => {
  it('refreshes at once (token not due) with the new IP; accepted → active, the session moves to the new IP', async () => {
    // Arrange
    const { auth, identityProvider, sessions } = setup(rotates, sessionExpiringIn(60_000));

    // Act
    const lookup = await auth.currentSession(signedIn(), NEW_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'active', accessToken: NEW_ACCESS, userId: 'user-1' });
    expect(identityProvider.calls.map((c) => c.ip)).toEqual([NEW_IP]);
    expect(sessions.get('session-1')?.loginIp).toBe(NEW_IP);
  });

  it('a later request from the new IP needs no other refresh', async () => {
    // Arrange
    const { auth, identityProvider } = setup(rotatesOnce(), sessionExpiringIn(60_000));
    await auth.currentSession(signedIn(), NEW_IP, 't-1');

    // Act
    const lookup = await auth.currentSession(signedIn(), NEW_IP, 't-2');

    // Assert
    expect(lookup.kind).toBe('active');
    expect(identityProvider.calls).toHaveLength(1);
  });

  it('refused → ip-changed: session deleted, cookie cleared, refresh.failed ip_refused', async () => {
    // Arrange
    const { auth, logger, sessions } = setup(rejects, sessionExpiringIn(60_000));
    const cookies = signedIn();

    // Act
    const lookup = await auth.currentSession(cookies, NEW_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'ip-changed' });
    expect(sessions.has('session-1')).toBe(false);
    expect(cookies.get('bff_session')).toBeUndefined();
    expect(logger.find('refresh.failed')?.fields).toEqual({
      reason: 'ip_refused',
      userId: 'user-1',
      traceId: 'trace-1'
    });
  });

  it('the provider down → unavailable; the old token is not used from the new IP, the session is kept', async () => {
    // Arrange
    const { auth, sessions } = setup(down, sessionExpiringIn(60_000));

    // Act
    const lookup = await auth.currentSession(signedIn(), NEW_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'unavailable' });
    expect(sessions.get('session-1')?.loginIp).toBe(LOGIN_IP);
  });

  it('a request without an IP refreshes too, without the IP header', async () => {
    // Arrange
    const { auth, identityProvider } = setup(rotates, sessionExpiringIn(60_000));

    // Act
    await auth.currentSession(signedIn(), null, 'trace-1');

    // Assert
    expect(identityProvider.calls).toHaveLength(1);
    expect(identityProvider.calls[0]?.ip).toBeNull();
  });

  it('two IPs at once: one refresh at a time, each with the latest token, both active', async () => {
    // Arrange: one-time refresh tokens, like the real provider
    const used = new Set<string>();
    let count = 1;
    const { auth, identityProvider } = setup((call) => {
      const token = call.form.get('refresh_token') ?? '';
      if (used.has(token)) return rejects();
      used.add(token);
      count += 1;
      return tokens(NEW_ACCESS, `refresh-${count}`)();
    }, sessionExpiringIn(0));

    // Act
    const lookups = await Promise.all([
      auth.currentSession(signedIn(), LOGIN_IP, 't-1'),
      auth.currentSession(signedIn(), NEW_IP, 't-2')
    ]);

    // Assert
    expect(lookups.map((l) => l.kind)).toEqual(['active', 'active']);
    expect(identityProvider.calls.map((c) => [c.form.get('refresh_token'), c.ip])).toEqual([
      ['refresh-1', LOGIN_IP],
      ['refresh-2', NEW_IP]
    ]);
  });
});

describe('auth session without a refresh token: no one to ask', () => {
  it('the token serves, from any IP, without calling the provider', async () => {
    // Arrange
    const { auth, identityProvider } = setup(issued, sessionExpiringIn(60_000, null));

    // Act
    const lookup = await auth.currentSession(signedIn(), NEW_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'active', accessToken: OLD_ACCESS, userId: 'user-1' });
    expect(identityProvider.calls).toEqual([]);
  });

  it('once the token expires → none: session deleted, cookie cleared, session.expired logged', async () => {
    // Arrange
    const { auth, identityProvider, logger, sessions } = setup(issued, sessionExpiringIn(0, null));
    const cookies = signedIn();

    // Act
    const lookup = await auth.currentSession(cookies, LOGIN_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'none' });
    expect(identityProvider.calls).toEqual([]);
    expect(sessions.has('session-1')).toBe(false);
    expect(cookies.get('bff_session')).toBeUndefined();
    expect(logger.find('session.expired')?.fields).toEqual({
      reason: 'no_refresh_token',
      userId: 'user-1',
      traceId: 'trace-1'
    });
  });

  it('a code exchange without refresh_token stores a session with none', async () => {
    // Arrange
    const { auth, sessions } = setup(() =>
      Promise.resolve(Response.json({ access_token: ACCESS, expires_in: 300 }))
    );
    const cookies = fakeCookieJar();
    const state = startSignIn(auth, cookies);

    // Act
    await auth.completeSignIn(cookies, { code: 'good-code', state }, LOGIN_IP, 'trace-1');

    // Assert
    expect(sessions.get(cookies.get('bff_session') ?? '')?.refreshToken).toBeNull();
  });
});

describe('auth session lifetime', () => {
  // The expiry's revoke runs after the timer returns: let its promises finish.
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  async function signIn(started: ReturnType<typeof setup>): Promise<FakeCookieJar> {
    const cookies = fakeCookieJar();
    const state = startSignIn(started.auth, cookies);
    await started.auth.completeSignIn(cookies, { code: 'good-code', state }, LOGIN_IP, 'trace-1');
    return cookies;
  }

  it('at the end of its lifetime the session is gone, with no request, and its refresh token revoked', async () => {
    // Arrange
    const started = setup(issued);
    const cookies = await signIn(started);
    const id = cookies.get('bff_session') ?? '';

    // Act
    started.scheduler.runDue(LIFETIME_MS);
    await settled();

    // Assert
    expect(started.sessions.has(id)).toBe(false);
    expect(started.identityProvider.calls.map((call) => call.path)).toEqual([
      '/oauth/token',
      '/oauth/revoke'
    ]);
    expect(started.identityProvider.calls[1]?.form.get('token')).toBe('refresh-1');
    expect(started.logger.find('session.expired')?.fields).toEqual({
      reason: 'lifetime',
      userId: 'user-1',
      revoked: true
    });
  });

  it('a failed revoke at the end is logged, and the session is gone anyway', async () => {
    // Arrange
    let calls = 0;
    const started = setup(() => (calls++ === 0 ? issued() : down()));
    const cookies = await signIn(started);
    const id = cookies.get('bff_session') ?? '';

    // Act
    started.scheduler.runDue(LIFETIME_MS);
    await settled();

    // Assert
    expect(started.sessions.has(id)).toBe(false);
    expect(started.logger.find('idp.unavailable')?.fields).toEqual({ during: 'expiry' });
    expect(started.logger.find('session.expired')?.fields).toMatchObject({ revoked: false });
  });

  it('a timer that fires early leaves the session and checks again for the time left', async () => {
    // Arrange
    const started = setup(issued);
    const cookies = await signIn(started);
    const id = cookies.get('bff_session') ?? '';

    // Act
    started.scheduler.fireEarly(1);

    // Assert
    expect(started.sessions.has(id)).toBe(true);
    expect(started.scheduler.pendingDelays()).toEqual([1]);
  });

  it('a request after its end finds no session, even before the timer runs', async () => {
    // Arrange
    const started = setup(rotates, sessionExpiringIn(LIFETIME_MS * 2));
    started.clock.advance(LIFETIME_MS);
    const cookies = signedIn();

    // Act
    const lookup = await started.auth.currentSession(cookies, LOGIN_IP, 'trace-1');

    // Assert
    expect(lookup).toEqual({ kind: 'none' });
    expect(started.identityProvider.calls.map((call) => call.path)).toEqual(['/oauth/revoke']);
    expect(cookies.get('bff_session')).toBeUndefined();
    expect(started.logger.find('session.expired')?.fields).toEqual({
      reason: 'lifetime',
      userId: 'user-1',
      revoked: true,
      traceId: 'trace-1'
    });
  });

  it('a refresh never extends it', async () => {
    // Arrange
    const started = setup(rotates, sessionExpiringIn(0));

    // Act
    await started.auth.currentSession(signedIn(), LOGIN_IP, 'trace-1');

    // Assert
    expect(started.sessions.get('session-1')?.endsAt).toBe(NOW.getTime() + LIFETIME_MS);
  });
});

describe('auth sign-out', () => {
  it('revokes the refresh token, deletes the session and clears the cookie, so a copied cookie stops working', async () => {
    // Arrange
    const { auth, identityProvider, logger, sessions } = setup(
      () => Promise.resolve(new Response(null)),
      sessionExpiringIn(60_000)
    );
    const cookies = signedIn();

    // Act
    const next = await auth.signOut(cookies, 'trace-1');

    // Assert
    expect(next).toMatch(/^https:\/\/idp\.example\/oauth\/end-session\?/);
    expect(identityProvider.calls[0]?.path).toBe('/oauth/revoke');
    expect(identityProvider.calls[0]?.form.get('token_type_hint')).toBe('refresh_token');
    expect(identityProvider.calls[0]?.form.get('token')).toBe('refresh-1');
    expect(sessions.has('session-1')).toBe(false);
    expect(cookies.get('bff_session')).toBeUndefined();
    expect(await auth.currentSession(signedIn(), LOGIN_IP, 'trace-2')).toEqual({ kind: 'none' });
    expect(logger.find('signout')?.fields).toEqual({ userId: 'user-1', revoked: true, traceId: 'trace-1' });
    expect(logger.serialized()).not.toContain('refresh-1');
    expect(logger.serialized()).not.toContain(ID_TOKEN);
  });

  it("sends the browser to the provider's end-session with the client id, the id_token and the post-logout uri", async () => {
    // Arrange
    const { auth } = setup(() => Promise.resolve(new Response(null)), sessionExpiringIn(60_000));

    // Act
    const next = await auth.signOut(signedIn(), 'trace-1');

    // Assert
    const url = new URL(next);
    expect(url.origin + url.pathname).toBe(`${IDP}/oauth/end-session`);
    expect([...url.searchParams.keys()].sort()).toEqual([
      'client_id',
      'id_token_hint',
      'post_logout_redirect_uri'
    ]);
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('id_token_hint')).toBe(ID_TOKEN);
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe(POST_LOGOUT_URI);
    expect(next).toContain('post_logout_redirect_uri=https%3A%2F%2Fapp.example%2Fsigned-out');
  });

  it('revokes and sends the browser to the local /signed-out when the session has no id_token', async () => {
    // Arrange
    const { auth, identityProvider } = setup(
      () => Promise.resolve(new Response(null)),
      sessionExpiringIn(60_000, 'refresh-1', null)
    );

    // Act
    const next = await auth.signOut(signedIn(), 'trace-1');

    // Assert
    expect(next).toBe('/signed-out');
    expect(identityProvider.calls.map((call) => call.path)).toEqual(['/oauth/revoke']);
  });

  it.each([
    ['cannot be reached', down],
    ['answers 503', () => Promise.resolve(new Response(null, { status: 503 }))]
  ])('still signs out and logs revoked false when the provider %s', async (_, answer) => {
    // Arrange
    const { auth, logger, sessions } = setup(answer, sessionExpiringIn(60_000));
    const cookies = signedIn();

    // Act
    const next = await auth.signOut(cookies, 'trace-1');

    // Assert
    expect(new URL(next).pathname).toBe('/oauth/end-session');
    expect(sessions.has('session-1')).toBe(false);
    expect(cookies.get('bff_session')).toBeUndefined();
    expect(logger.find('signout')?.fields.revoked).toBe(false);
    expect(logger.find('idp.unavailable')?.fields).toEqual({ during: 'signout', traceId: 'trace-1' });
  });

  it('does not call the provider and sends the browser to the local /signed-out when there is no session', async () => {
    // Arrange
    const { auth, identityProvider, logger } = setup(rotates);

    // Act
    const next = await auth.signOut(fakeCookieJar({ bff_session: 'garbage' }), 'trace-1');

    // Assert
    expect(next).toBe('/signed-out');
    expect(identityProvider.calls).toEqual([]);
    expect(logger.find('signout')?.fields).toEqual({ revoked: false, traceId: 'trace-1' });
  });
});

describe('auth CSRF check', () => {
  const APP = 'https://app.example';
  const incoming = (
    method: string,
    origin: string | null,
    secFetchSite: string | null = null
  ): CsrfCheck => ({
    method,
    route: '/api/v1/orders',
    origin,
    secFetchSite,
    appOrigin: APP
  });

  it.each([
    ['a GET from another site', incoming('GET', 'https://evil.example')],
    ['a POST from the app', incoming('POST', APP)],
    ['a PUT from the app', incoming('PUT', APP)],
    ['a POST without Origin but same-origin fetch metadata', incoming('POST', null, 'same-origin')]
  ])('allows %s', (_, request) => {
    // Arrange
    const { auth } = setup(rotates);

    // Act
    const refusal = auth.checkCsrf(request, 'trace-1');

    // Assert
    expect(refusal).toBeNull();
  });

  it.each([
    ['a POST from another site', incoming('POST', 'https://evil.example')],
    ['a DELETE from a sibling port', incoming('DELETE', 'https://app.example:8443')],
    ['a POST without Origin from another site', incoming('POST', null, 'cross-site')],
    ['a POST with no origin information at all', incoming('POST', null, null)]
  ])('refuses %s with a 403 csrf-rejected and logs csrf.rejected', (_, request) => {
    // Arrange
    const { auth, logger } = setup(rotates);

    // Act
    const refusal = auth.checkCsrf(request, 'trace-1');

    // Assert
    expect(refusal).toEqual({ status: 403, body: { error: { code: 'csrf-rejected' } } });
    expect(logger.find('csrf.rejected')).toEqual({
      level: 'warn',
      event: 'csrf.rejected',
      fields: { method: request.method, route: '/api/v1/orders', traceId: 'trace-1' }
    });
  });
});

describe('pkceChallenge', () => {
  it('computes the S256 challenge of the RFC 7636 appendix B example', () => {
    // Act
    const challenge = pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');

    // Assert
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

describe('userIdOf', () => {
  it('reads the subject of a JWT', () => {
    // Act / Assert
    expect(userIdOf(accessTokenFor('3f2504e0-4f89-11d3-9a0c-0305e82c3301'))).toBe(
      '3f2504e0-4f89-11d3-9a0c-0305e82c3301'
    );
  });

  it.each([['opaque'], ['a.%%%.c'], [`a.${Buffer.from('{"sub":7}').toString('base64url')}.c`]])(
    'gives null for %s',
    (token) => {
      // Act / Assert
      expect(userIdOf(token)).toBeNull();
    }
  );
});

describe('safeReturnPath', () => {
  it.each([['/'], ['/orders'], ['/orders/42?tab=fills&x=%20y'], ['/a/b#c'], ['/~!$&()*+,;=:@']])(
    'keeps the path on this site %s',
    (path) => {
      // Act / Assert
      expect(safeReturnPath(path)).toBe(path);
    }
  );

  it.each([
    ['null', null],
    ['empty', ''],
    ['another origin, protocol-relative', '//evil.com'],
    ['a backslash browsers read as a slash', '/\\evil.com'],
    ['an absolute URL', 'https://x'],
    ['a relative path', 'orders'],
    ['a space', '/a b'],
    ['a control character', '/a\tb'],
    ['a DEL character', '/a\u007fb'],
    ['non-ASCII', '/pedidos/ação']
  ])('gives / for %s', (_, candidate) => {
    // Act / Assert
    expect(safeReturnPath(candidate)).toBe('/');
  });
});
