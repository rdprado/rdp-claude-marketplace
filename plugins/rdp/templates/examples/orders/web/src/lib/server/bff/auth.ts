// Example code (RDP orders example): a placeholder. Change it or delete it to fit your project.
// The BFF's sign-in and session: authorization code + PKCE with the identity provider, the tokens kept on
// the server, refresh with rotation, sign-out, and the CSRF check. The browser holds only a random
// session id in an HttpOnly cookie: never a token, not even encrypted.
// The identity provider is kr-identity (locally, the API's dev identity provider, which answers the same
// way): `{authority}/authorize`, `/oauth/token`, `/oauth/revoke`, `/oauth/end-session`. This BFF is a
// registered client: client id + scope on every call, and in HML/PRD a client secret (form field
// `client_secret`), so only this BFF can redeem a code or send the user's IP header.
// Sign-in comes back to where the user was (a safe path kept on the server); sign-out ends the provider's
// login for this app too (end-session with the id_token as hint).
// The session lives `sessionLifetimeMs` (Session:LifetimeHours, the developer's choice, shorter than the
// refresh token's cap): it is the cookie's Max-Age, and on the server a timer drops the session at that same
// moment (the BFF never sees the cookie expire) and revokes its refresh token. Within it, the identity provider decides about the session:
// the BFF sends it the user's IP on the code exchange and on every refresh, and a request from another IP
// than the session's refreshes at once with that IP. Refused → the session ends (ip-changed); the provider down → unavailable, and the old token is
// never used from the new IP. Without a refresh token there is no one to ask: the token serves until it
// expires, then the user signs in again.
// No hub here. If the BFF proxied a connection that stays open (a SignalR hub, a WebSocket), the token sent
// when it opened would expire while it stays open: after each refresh the BFF would send the new token to
// the upstream for that connection, and never close it itself (the upstream decides).
import { createHash, randomBytes } from 'node:crypto';
import { isObject } from './isObject.ts';
import type { Logger } from './observability.ts';

// The part of `fetch` the BFF uses; the real one fits.
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type CookieOptions = {
  readonly path: string;
  readonly httpOnly: true;
  readonly secure: true;
  readonly sameSite: 'lax' | 'strict';
  readonly maxAge?: number;
};

// The request's cookies. SvelteKit's `event.cookies` fits as is.
export type CookieJar = {
  get(name: string): string | undefined;
  set(name: string, value: string, options: CookieOptions): void;
  delete(name: string, options: { readonly path: string }): void;
};

// What the server keeps per session id.
export type Session = {
  readonly accessToken: string;
  // null: the provider gave none, so the session ends when the access token expires.
  readonly refreshToken: string | null;
  // The provider's latest id_token, only ever sent back to it as the sign-out's id_token_hint (null: it
  // gave none, so sign-out can't end the provider's login).
  readonly idToken: string | null;
  // When the access token expires, epoch milliseconds.
  readonly expiresAt: number;
  // The IP the provider last accepted for this session (null: the request had none).
  readonly loginIp: string | null;
  // When the session (and its cookie) ends, epoch milliseconds: sign-in + the session lifetime.
  readonly endsAt: number;
};

export type SessionLookup =
  | { readonly kind: 'active'; readonly accessToken: string; readonly userId: string | null }
  | { readonly kind: 'none' } // no session, or it can't be renewed: sign in again
  | { readonly kind: 'ip-changed' } // the provider refused the session from this request's IP: sign in again
  | { readonly kind: 'unavailable' }; // the identity provider is down: try again later

export type SignInCallback = {
  readonly code: string | null;
  readonly state: string | null;
};

// `returnPath`: where the browser goes next, a path on this site (see safeReturnPath).
export type SignInOutcome =
  { readonly kind: 'signed-in'; readonly returnPath: string } | { readonly kind: 'failed' };

export type CsrfCheck = {
  readonly method: string;
  readonly route: string;
  readonly origin: string | null;
  readonly secFetchSite: string | null;
  readonly appOrigin: string;
};

// The refusal the entry sends back, in the API's error shape.
export type CsrfRefusal = {
  readonly status: 403;
  readonly body: { readonly error: { readonly code: 'csrf-rejected' } };
};

export type IdentityProviderClient = {
  readonly authority: string;
  readonly clientId: string;
  readonly scope: string;
  // "": a public client (local development only); otherwise sent as the form field `client_secret`.
  readonly clientSecret: string;
};

export type AuthOptions = {
  readonly identityProvider: IdentityProviderClient;
  readonly redirectUri: string;
  // Where the provider sends the browser after its end-session (IdentityProvider:PostLogoutRedirectUri),
  // registered there exactly like redirectUri.
  readonly postLogoutRedirectUri: string;
  // The header that carries the user's IP to the identity provider (IdentityProvider:ClientIpHeader). The
  // provider should trust it only from a confidential client, so only this BFF can set it.
  readonly clientIpHeader: string;
  // How long a session and its cookie live (Session:LifetimeHours).
  readonly sessionLifetimeMs: number;
  readonly fetch: Fetch;
  readonly now: () => Date;
  // Runs `run` after `delayMs`; the real one is `runLater` below, tests pass a fake.
  readonly schedule: Schedule;
  readonly logger: Logger;
  // In memory by default: a restart signs everyone out, and the BFF runs as one instance. Sessions stay
  // until sign-out, a failed refresh or the end of their lifetime.
  readonly sessions?: Map<string, Session>;
};

export type Schedule = (delayMs: number, run: () => void) => void;

export type Auth = ReturnType<typeof createAuth>;

type SignInAttempt = {
  readonly state: string;
  readonly codeVerifier: string;
  readonly startedAt: number;
  readonly returnPath: string;
};
type FailureReason = 'expired' | 'invalid_state' | 'invalid_code' | 'idp_down';
type TokenSet = {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly idToken: string | null;
  readonly expiresInSeconds: number;
};
// `rejected` is the provider's `invalid_grant` (bad, expired, revoked or reused code/token).
type TokenResult =
  | { readonly kind: 'issued'; readonly tokens: TokenSet }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'unavailable' };
type Renewal =
  | { readonly kind: 'renewed'; readonly session: Session }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'unavailable' };

const SESSION_COOKIE = 'bff_session';
const SIGN_IN_COOKIE = 'bff_signin';
const CALLBACK_PATH = '/auth/callback';
// The BFF's own page after a sign-out the provider has nothing to end for.
const SIGNED_OUT_PATH = '/signed-out';
const SIGN_IN_MAX_AGE_SECONDS = 600;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Lax, not Strict: the identity provider sends the browser back with a cross-site redirect, and the
// sign-in cookie must come with it. Mutating requests are covered by the CSRF check.
const sessionCookie: CookieOptions = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' };
const signInCookie: CookieOptions = {
  ...sessionCookie,
  path: CALLBACK_PATH,
  maxAge: SIGN_IN_MAX_AGE_SECONDS
};

export function createAuth(options: AuthOptions) {
  const { redirectUri, now, logger } = options;
  const idp = identityProvider(
    options.identityProvider,
    options.clientIpHeader,
    options.postLogoutRedirectUri,
    options.fetch
  );
  const sessions = options.sessions ?? new Map<string, Session>();
  // Keyed by the random id in the sign-in cookie: state + PKCE verifier never leave the server.
  const signIns = new Map<string, SignInAttempt>();
  // Keyed by session id, whatever the IP: one renewal at a time, because a second call would present an
  // already-rotated refresh token and the provider would revoke the whole sign-in. A request that finds one
  // waits for it, then looks at the session again (that renewal may have been for another IP).
  const renewals = new Map<string, Promise<Renewal>>();

  // Starts a sign-in and returns where to send the browser. `returnUrl`: where the user was (from the
  // request, so untrusted): kept here on the server, never in a cookie or the state, as a safe path.
  function startSignIn(cookies: CookieJar, returnUrl: string | null): string {
    forgetExpiredSignIns();
    const attempt = {
      state: randomBytes(16).toString('base64url'),
      codeVerifier: randomBytes(32).toString('base64url'),
      startedAt: now().getTime(),
      returnPath: safeReturnPath(returnUrl)
    };
    const id = newId();
    signIns.set(id, attempt);
    cookies.set(SIGN_IN_COOKIE, id, signInCookie);
    return idp.authorizeUrl(redirectUri, attempt.state, pkceChallenge(attempt.codeVerifier));
  }

  // Finishes it on /auth/callback: checks the state, exchanges the code, stores the tokens.
  // `clientIp`: this request's IP, from the connection (null: none).
  async function completeSignIn(
    cookies: CookieJar,
    callback: SignInCallback,
    clientIp: string | null,
    traceId: string
  ): Promise<SignInOutcome> {
    const id = cookies.get(SIGN_IN_COOKIE);
    const attempt = id === undefined ? undefined : signIns.get(id);
    if (id !== undefined) signIns.delete(id); // one attempt, one callback
    cookies.delete(SIGN_IN_COOKIE, { path: CALLBACK_PATH });
    if (!attempt || isExpired(attempt)) return failSignIn('expired', traceId);
    if (callback.state !== attempt.state) return failSignIn('invalid_state', traceId);
    if (!callback.code) return failSignIn('invalid_code', traceId);

    const result = await idp.exchangeCode(callback.code, redirectUri, attempt.codeVerifier, clientIp);
    if (result.kind === 'unavailable') {
      logger.error('idp.unavailable', { during: 'signin', traceId });
      return failSignIn('idp_down', traceId);
    }
    if (result.kind === 'rejected') return failSignIn('invalid_code', traceId);

    const sessionId = newId();
    const { tokens } = result;
    const endsAt = now().getTime() + options.sessionLifetimeMs;
    sessions.set(sessionId, sessionFrom(tokens, tokens.refreshToken, tokens.idToken, clientIp, endsAt));
    void expireWhenOver(sessionId);
    cookies.set(SESSION_COOKIE, sessionId, {
      ...sessionCookie,
      maxAge: Math.floor(options.sessionLifetimeMs / 1000)
    });
    logger.info('signin.ok', { userId: userIdOf(result.tokens.accessToken), traceId });
    return { kind: 'signed-in', returnPath: attempt.returnPath };
  }

  // The access token for this request, renewed with the rotating refresh token once it has expired, or at
  // once when the request comes from another IP than the session's. `clientIp`: from the connection.
  async function currentSession(
    cookies: CookieJar,
    clientIp: string | null,
    traceId: string
  ): Promise<SessionLookup> {
    const id = cookies.get(SESSION_COOKIE);
    let stored = id === undefined ? undefined : sessions.get(id);
    if (id === undefined || !stored) return { kind: 'none' }; // an unknown id counts as no session
    while (stored) {
      const lookup = await lookUp(id, stored, clientIp, traceId);
      if (lookup !== 'look-again') {
        if (lookup.kind === 'none' || lookup.kind === 'ip-changed') {
          cookies.delete(SESSION_COOKIE, { path: sessionCookie.path });
        }
        return lookup;
      }
      stored = sessions.get(id);
    }
    cookies.delete(SESSION_COOKIE, { path: sessionCookie.path }); // ended while this request waited
    return { kind: 'none' };
  }

  async function lookUp(
    id: string,
    stored: Session,
    clientIp: string | null,
    traceId: string
  ): Promise<SessionLookup | 'look-again'> {
    if (await endIfOver(id, traceId)) return { kind: 'none' }; // its timer may not have run yet
    const pending = renewals.get(id);
    if (pending) return (await pending).kind === 'unavailable' ? { kind: 'unavailable' } : 'look-again';

    const expired = stored.expiresAt <= now().getTime();
    if (stored.refreshToken === null) {
      if (!expired) return active(stored); // no one to ask: the token serves until it expires
      sessions.delete(id);
      logger.info('session.expired', {
        reason: 'no_refresh_token',
        userId: userIdOf(stored.accessToken),
        traceId
      });
      return { kind: 'none' };
    }
    const newIp = clientIp !== stored.loginIp;
    if (!expired && !newIp) return active(stored);

    const renewal = await renew(id, stored, stored.refreshToken, clientIp, traceId);
    switch (renewal.kind) {
      case 'renewed':
        return active(renewal.session); // same id: the cookie doesn't change
      case 'rejected':
        return { kind: newIp ? 'ip-changed' : 'none' };
      case 'unavailable':
        return { kind: 'unavailable' }; // keep the session: it may still be good
    }
  }

  function renew(
    id: string,
    stored: Session,
    refreshToken: string,
    clientIp: string | null,
    traceId: string
  ): Promise<Renewal> {
    const renewal = refresh(id, stored, refreshToken, clientIp, traceId).finally(() => renewals.delete(id));
    renewals.set(id, renewal);
    return renewal;
  }

  async function refresh(
    id: string,
    stored: Session,
    refreshToken: string,
    clientIp: string | null,
    traceId: string
  ): Promise<Renewal> {
    const userId = userIdOf(stored.accessToken);
    const result = await idp.refresh(refreshToken, clientIp);
    if (result.kind === 'unavailable') {
      logger.error('idp.unavailable', { during: 'refresh', traceId });
      logger.warn('refresh.failed', { reason: 'idp_down', userId, traceId });
      return { kind: 'unavailable' };
    }
    if (result.kind === 'rejected') {
      // Expired, revoked, a rotated token used again (the provider spots reuse), or this IP refused.
      sessions.delete(id);
      const reason = clientIp === stored.loginIp ? 'revoked' : 'ip_refused';
      logger.warn('refresh.failed', { reason, userId, traceId });
      return { kind: 'rejected' };
    }

    const { tokens } = result;
    const session = sessionFrom(
      tokens,
      tokens.refreshToken ?? refreshToken, // none in the answer: the current one stays good (RFC 6749 §6)
      tokens.idToken ?? stored.idToken, // none in the answer: the current one still names the sign-in
      clientIp ?? stored.loginIp, // accepted by the provider from this IP
      stored.endsAt // a refresh never extends the session
    );
    if (sessions.has(id)) sessions.set(id, session); // unless it signed out meanwhile
    logger.info('refresh.ok', { userId, traceId });
    return { kind: 'renewed', session };
  }

  // Deletes the session and revokes the refresh token at the identity provider, so a copied cookie stops
  // working too. The user is signed out of this browser either way; a failed revoke only leaves the token
  // to expire. Returns where the browser goes next: the provider's end-session with the id_token as hint,
  // so the provider ends this app's login too (else the next sign-in skips the login page); kr keeps one
  // login per app or SSO group, so other apps stay signed in. No session or no id_token: nothing the
  // provider would end without asking the user, so the BFF's own page.
  async function signOut(cookies: CookieJar, traceId: string): Promise<string> {
    const id = cookies.get(SESSION_COOKIE);
    const stored = id === undefined ? undefined : sessions.get(id);
    cookies.delete(SESSION_COOKIE, { path: sessionCookie.path });
    if (id === undefined || !stored) {
      logger.info('signout', { revoked: false, traceId });
      return SIGNED_OUT_PATH;
    }

    sessions.delete(id);
    const revoked = stored.refreshToken === null ? false : await idp.revoke(stored.refreshToken);
    if (!revoked && stored.refreshToken !== null) {
      logger.error('idp.unavailable', { during: 'signout', traceId });
    }
    logger.info('signout', { userId: userIdOf(stored.accessToken), revoked, traceId });
    return stored.idToken === null ? SIGNED_OUT_PATH : idp.endSessionUrl(stored.idToken);
  }

  // Refuses mutating requests that don't come from the app's own origin: the session cookie goes with
  // every request the browser makes, so this is what stops another site from posting with it.
  // null: let the request through; otherwise the refusal to send instead.
  function checkCsrf(request: CsrfCheck, traceId: string): CsrfRefusal | null {
    if (SAFE_METHODS.has(request.method.toUpperCase())) return null;
    if (isSameOrigin(request)) return null;
    logger.warn('csrf.rejected', { method: request.method, route: request.route, traceId });
    return { status: 403, body: { error: { code: 'csrf-rejected' } } };
  }

  function failSignIn(reason: FailureReason, traceId: string): SignInOutcome {
    logger.warn('signin.failed', { reason, traceId });
    return { kind: 'failed' };
  }

  // Drops the session once its lifetime is over, else checks again when it should be.
  async function expireWhenOver(id: string): Promise<void> {
    const stored = sessions.get(id);
    if (!stored) return; // signed out or ended already
    const left = stored.endsAt - now().getTime();
    if (left > 0) options.schedule(left, () => void expireWhenOver(id));
    else await endIfOver(id, null);
  }

  // true: the session's lifetime is over (its cookie expired at that same moment), and it is gone now.
  // Its refresh token is revoked too: otherwise it stays valid at the provider until its cap, and with no
  // one using it, reuse detection can't catch a stolen copy. Best effort: one try; a failure is logged.
  async function endIfOver(id: string, traceId: string | null): Promise<boolean> {
    const stored = sessions.get(id);
    if (!stored || stored.endsAt > now().getTime()) return false;
    sessions.delete(id);
    const trace = traceId === null ? {} : { traceId };
    const revoked = stored.refreshToken === null ? false : await idp.revoke(stored.refreshToken);
    if (!revoked && stored.refreshToken !== null)
      logger.error('idp.unavailable', { during: 'expiry', ...trace });
    logger.info('session.expired', {
      reason: 'lifetime',
      userId: userIdOf(stored.accessToken),
      revoked,
      ...trace
    });
    return true;
  }

  function sessionFrom(
    tokens: TokenSet,
    refreshToken: string | null,
    idToken: string | null,
    loginIp: string | null,
    endsAt: number
  ): Session {
    return {
      accessToken: tokens.accessToken,
      refreshToken,
      idToken,
      expiresAt: now().getTime() + tokens.expiresInSeconds * 1000,
      loginIp,
      endsAt
    };
  }

  function isExpired(attempt: SignInAttempt): boolean {
    return now().getTime() - attempt.startedAt > SIGN_IN_MAX_AGE_SECONDS * 1000;
  }

  function forgetExpiredSignIns(): void {
    for (const [id, attempt] of signIns) if (isExpired(attempt)) signIns.delete(id);
  }

  return { startSignIn, completeSignIn, currentSession, signOut, checkCsrf };
}

// The real Schedule. setTimeout holds at most ~24.8 days: a longer wait fires early, and expireWhenOver
// checks again. unref: a pending expiry never keeps the process alive.
const MAX_TIMER_MS = 2_147_483_647;

export function runLater(delayMs: number, run: () => void): void {
  setTimeout(run, Math.min(delayMs, MAX_TIMER_MS)).unref();
}

// S256 (RFC 7636): BASE64URL(SHA256(verifier)).
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

// A path on this site, or "/": one leading "/" not followed by another ("//host" is another origin), no
// backslash (browsers read it as "/"), and only printable ASCII: no spaces or control characters, and
// nothing a Location header would refuse.
export function safeReturnPath(candidate: string | null): string {
  if (!candidate?.startsWith('/') || candidate.startsWith('//')) return '/';
  return /^[!-~]+$/.test(candidate) && !candidate.includes('\\') ? candidate : '/';
}

// The user id (`sub`) of an access token, for log lines only. Not verified here: the API verifies the
// token on every call.
export function userIdOf(accessToken: string): string | null {
  const payload = accessToken.split('.')[1];
  if (!payload) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return isObject(claims) && typeof claims.sub === 'string' ? claims.sub : null;
  } catch {
    return null; // not a JWT: logs go without a user id
  }
}

// From the platform's cryptographic generator, never Math.random: whoever guesses an id holds the session.
function newId(): string {
  return randomBytes(32).toString('base64url');
}

function active(session: Session): SessionLookup {
  return { kind: 'active', accessToken: session.accessToken, userId: userIdOf(session.accessToken) };
}

// Browsers send Origin on every cross-origin or non-GET fetch; Sec-Fetch-Site covers the rare request
// without it. Neither header can be set by page JavaScript.
function isSameOrigin(request: CsrfCheck): boolean {
  if (request.origin !== null) return request.origin === request.appOrigin;
  return request.secFetchSite === 'same-origin';
}

// The identity provider's endpoints (kr-identity): `{authority}/authorize`, `/oauth/token`, `/oauth/revoke`,
// `/oauth/end-session`.
function identityProvider(
  client: IdentityProviderClient,
  clientIpHeader: string,
  postLogoutRedirectUri: string,
  fetch: Fetch
) {
  const { authority, clientId, scope, clientSecret } = client;

  // Both name the client; a confidential one adds its secret (kr-identity reads it from the form).
  function clientForm(): Record<string, string> {
    return clientSecret === ''
      ? { client_id: clientId }
      : { client_id: clientId, client_secret: clientSecret };
  }

  // null: the provider can't be reached. `clientIp` goes in its header (none: no header).
  async function post(
    path: string,
    form: Record<string, string>,
    clientIp: string | null = null
  ): Promise<Response | null> {
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json'
    };
    if (clientIp !== null) headers[clientIpHeader] = clientIp;
    try {
      return await fetch(`${authority}${path}`, {
        method: 'POST',
        headers,
        body: new URLSearchParams({ ...form, ...clientForm() })
      });
    } catch {
      return null;
    }
  }

  // `refused`: which statuses mean the grant itself was refused, so the user signs in again.
  async function requestTokens(
    form: Record<string, string>,
    clientIp: string | null,
    refused: (status: number) => boolean
  ): Promise<TokenResult> {
    const response = await post('/oauth/token', form, clientIp);
    if (response === null) return { kind: 'unavailable' };
    if (refused(response.status)) return { kind: 'rejected' };
    if (!response.ok) return { kind: 'unavailable' };
    const tokens = parseTokens(await response.json().catch(() => null));
    return tokens ? { kind: 'issued', tokens } : { kind: 'unavailable' };
  }

  return {
    authorizeUrl(redirectUri: string, state: string, codeChallenge: string): string {
      const query = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        scope,
        redirect_uri: redirectUri,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256'
      });
      return `${authority}/authorize?${query}`;
    },
    exchangeCode(
      code: string,
      redirectUri: string,
      codeVerifier: string,
      clientIp: string | null
    ): Promise<TokenResult> {
      return requestTokens(
        { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier },
        clientIp,
        (status) => status >= 400 && status < 500
      );
    },
    // Only 400 (invalid_grant) ends the user's session. Any other 4xx (401 invalid_client after a wrong
    // secret, 429) is the BFF's or the provider's problem and must not sign everybody out.
    refresh(refreshToken: string, clientIp: string | null): Promise<TokenResult> {
      return requestTokens(
        { grant_type: 'refresh_token', refresh_token: refreshToken },
        clientIp,
        (status) => status === 400
      );
    },
    // RFC 7009: the provider answers 200 even for an unknown token, so anything else is a failure.
    async revoke(refreshToken: string): Promise<boolean> {
      const response = await post('/oauth/revoke', {
        token: refreshToken,
        token_type_hint: 'refresh_token'
      });
      return response?.ok === true;
    },
    // OIDC RP-Initiated Logout 1.0: the browser goes there. The id_token_hint proves this client asked, so
    // the provider ends this app's login without a "Sign out?" page; without it the provider must ask.
    // In the browser's URL by the spec (front channel); an id_token is no credential for any API.
    endSessionUrl(idToken: string): string {
      const query = new URLSearchParams({
        client_id: clientId,
        id_token_hint: idToken,
        post_logout_redirect_uri: postLogoutRedirectUri
      });
      return `${authority}/oauth/end-session?${query}`;
    }
  };
}

// A token answer without the expected fields counts as the provider failing. The refresh token is optional:
// a provider may give none (no refresh) or keep the current one on a refresh. So is the id_token (only with
// `openid` in the scope).
function parseTokens(json: unknown): TokenSet | null {
  if (!isObject(json)) return null;
  const { access_token, refresh_token, id_token, expires_in } = json;
  if (typeof access_token !== 'string' || typeof expires_in !== 'number') return null;
  if (refresh_token !== undefined && typeof refresh_token !== 'string') return null;
  if (id_token !== undefined && typeof id_token !== 'string') return null;
  return {
    accessToken: access_token,
    refreshToken: refresh_token || null,
    idToken: id_token || null,
    expiresInSeconds: expires_in
  };
}
