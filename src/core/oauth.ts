// The OAuth 2.1 / OpenID Connect calls to Authalla: the authorization URL,
// the code exchange, refresh, revocation and the logout URL. The endpoints
// are Authalla's fixed paths under the tenant's URL, so there is no
// discovery round trip.

import type { ResolvedConfig } from "./config.js";
import { decodeJwtPayload } from "./seal.js";

export type TokenResponse = {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
};

// OAuthError is an error Authalla answered with, e.g. invalid_grant when a
// refresh token was revoked. A network failure is a plain Error instead.
export class OAuthError extends Error {
  name = "AuthallaOAuthError";
  constructor(
    readonly error: string,
    readonly description: string | undefined,
    readonly status: number,
  ) {
    super(description ? `${error}: ${description}` : error);
  }
}

/** Parameters an app may add to the authorization request. */
export type SignInParams = {
  /** Fills in the email on Authalla's page. */
  loginHint?: string;
  /** The page's language, e.g. "fi" or "sv en" (OIDC ui_locales). */
  uiLocales?: string;
  /**
   * "create" opens on sign-up, "login" asks the user to sign in again.
   * "passkey" has a signed-in user add a passkey: they sign in again first
   * unless they did within five minutes, and choosing Not now comes back as
   * access_denied.
   */
  prompt?: "create" | "login" | "passkey";
  /** Whole seconds since the user last signed in before they must sign in again; a fraction is rounded down. */
  maxAge?: number;
};

const TIMEOUT_MS = 10_000;

export function authorizationUrl(
  config: ResolvedConfig,
  { state, nonce, codeChallenge, params }: { state: string; nonce: string; codeChallenge: string; params: SignInParams },
): string {
  const url = new URL(`${config.issuer}/oauth2/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", config.scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (params.loginHint) url.searchParams.set("login_hint", params.loginHint);
  if (params.uiLocales) url.searchParams.set("ui_locales", params.uiLocales);
  if (params.prompt) url.searchParams.set("prompt", params.prompt);
  if (params.maxAge !== undefined) url.searchParams.set("max_age", String(params.maxAge));
  return url.toString();
}

// clientRequest posts a form to one of Authalla's endpoints, authenticating
// the app with HTTP Basic when it has a secret and with client_id alone when
// it is a public app.
async function clientRequest(config: ResolvedConfig, path: string, form: Record<string, string>): Promise<Response> {
  const body = new URLSearchParams(form);
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (config.clientSecret) {
    const credentials = `${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`;
    headers.Authorization = `Basic ${btoa(credentials)}`;
  } else {
    body.set("client_id", config.clientId);
  }
  return fetch(`${config.issuer}${path}`, {
    method: "POST",
    headers,
    body,
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function tokenRequest(config: ResolvedConfig, form: Record<string, string>): Promise<TokenResponse> {
  const response = await clientRequest(config, "/oauth2/token", form);
  const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  if (!response.ok || !body || typeof body.access_token !== "string") {
    const error = typeof body?.error === "string" ? body.error : "server_error";
    const description = typeof body?.error_description === "string" ? body.error_description : undefined;
    throw new OAuthError(error, description ?? (response.ok ? "The token response had no access token" : undefined), response.status);
  }
  return body as TokenResponse;
}

export function exchangeCode(config: ResolvedConfig, code: string, codeVerifier: string): Promise<TokenResponse> {
  return tokenRequest(config, {
    grant_type: "authorization_code",
    code,
    redirect_uri: config.redirectUri,
    code_verifier: codeVerifier,
  });
}

export function refreshTokens(config: ResolvedConfig, refreshToken: string): Promise<TokenResponse> {
  return tokenRequest(config, { grant_type: "refresh_token", refresh_token: refreshToken });
}

// revoke ends the grant (RFC 7009). Revoking either token revokes the whole
// grant at Authalla, refresh token included.
export async function revoke(config: ResolvedConfig, token: string, hint: "refresh_token" | "access_token"): Promise<void> {
  const response = await clientRequest(config, "/oauth2/revoke", { token, token_type_hint: hint });
  if (!response.ok) throw new OAuthError("revocation_failed", undefined, response.status);
}

export function logoutUrl(config: ResolvedConfig): string {
  const url = new URL(`${config.issuer}/oauth2/logout`);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("post_logout_redirect_uri", config.postLogoutRedirectUri);
  return url.toString();
}

// How far this server's clock may be ahead of Authalla's before a time in an
// ID token counts as too long ago. Synced clocks differ by well under a
// second, so a minute forgives a badly synced one, and is still short next
// to the 15 minutes an ID token lasts by default.
const CLOCK_TOLERANCE_SECONDS = 60;

// numericDate reads a claim that is a time, in seconds since the epoch.
// isFinite, because JSON.parse reads 1e999 as Infinity.
function numericDate(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// expiryProblem says why a just-received ID token's exp rules it out, or
// undefined when the token is current. Never for a stored token: that one is
// kept for the user's claims and outlives its exp, and the refresh token
// decides when the session is over.
export function expiryProblem(claims: Record<string, unknown>): string | undefined {
  const exp = numericDate(claims.exp);
  if (exp === undefined) return "The ID token has no valid expiry time";
  if (Date.now() / 1000 >= exp + CLOCK_TOLERANCE_SECONDS) return "The ID token has expired; check this server's clock";
  return undefined;
}

/** How recent a sign-in has to be. */
export type SignInAge = {
  /** Seconds between the user signing in and startedAt, at most. */
  max: number;
  /** When the app started the sign-in, in milliseconds since the epoch. */
  startedAt: number;
};

// signInAge is the age the parameters ask for, if any. prompt=login wants a
// sign-in made for this request, which is an age of 0.
export function signInAge(params: SignInParams): SignInAge | undefined {
  const max = params.prompt === "login" ? 0 : params.maxAge;
  return max === undefined ? undefined : { max, startedAt: Date.now() };
}

// checkSignInAge holds a sign-in to the age it asked for. Authalla has the
// user sign in again when needed, but prompt and max_age travel in the
// address, where the browser can take them out, so auth_time has to bear it
// out. It counts from when the sign-in started: a user may spend minutes on
// Authalla's pages after signing in.
export function checkSignInAge(claims: Record<string, unknown>, age: SignInAge): void {
  const authTime = numericDate(claims.auth_time);
  if (authTime === undefined) throw new OAuthError("invalid_id_token", "The ID token doesn't say when the user signed in", 0);
  if (authTime < age.startedAt / 1000 - age.max - CLOCK_TOLERANCE_SECONDS) {
    throw new OAuthError("sign_in_too_old", "The user signed in longer ago than this sign-in allows", 0);
  }
}

// readIdToken checks the ID token's claims and returns them. The signature
// is not checked: the token came straight from Authalla's token endpoint
// over TLS, which OpenID Connect Core 3.1.3.7 accepts in place of it. The
// claims still have to be for this app alone, from this tenant, and carry
// the nonce this sign-in sent. Only for a token just received, and
// expiryProblem goes with it.
export function readIdToken(
  config: ResolvedConfig,
  idToken: string,
  expectedNonce: string | undefined,
): Record<string, unknown> {
  const claims = decodeJwtPayload(idToken);
  if (!claims) throw new OAuthError("invalid_id_token", "The ID token could not be read", 0);
  if (claims.iss !== config.issuer) {
    throw new OAuthError("invalid_id_token", `The ID token is from ${String(claims.iss)}, not ${config.issuer}`, 0);
  }
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  // Authalla issues an ID token to one app, so any other audience is one the
  // app has no reason to trust.
  if (audience.length === 0 || audience.some((aud) => aud !== config.clientId)) {
    throw new OAuthError("invalid_id_token", "The ID token is for another app", 0);
  }
  if (expectedNonce !== undefined && claims.nonce !== expectedNonce) {
    throw new OAuthError("invalid_id_token", "The ID token's nonce doesn't match this sign-in", 0);
  }
  if (typeof claims.sub !== "string" || !claims.sub) throw new OAuthError("invalid_id_token", "The ID token has no subject", 0);
  return claims;
}
