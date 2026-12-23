import type { Infer } from "convex/values";
import {
  createRemoteJWKSet,
  customFetch,
  type FetchImplementation,
  errors as joseErrors,
  jwtVerify,
} from "jose";
import type { SsoIdentity, tokenAuthMethodV } from "./ssoSchema";

/**
 * The OpenID Connect relying party behind enterprise SSO (docs/SSO.md): discovery, the
 * authorization code exchange with PKCE, and id_token validation against the issuer's JWKS.
 * Convex Auth 2.1.0 has no public generic OIDC method, so Zelto speaks the protocol itself
 * and hands the verified identity to Convex Auth's session core (lib/sso.ts).
 */

type TokenAuthMethod = Infer<typeof tokenAuthMethodV>;

/** Thrown with a code the Studio shows (`describeAuthError`) and a detail for the logs. */
export class OidcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** HTTPS, or plain HTTP on a loopback host for local testing (as Convex Auth allows). */
export function isSecureUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"))
    );
  } catch {
    return false;
  }
}

/** The issuer as entered, without a trailing slash (OIDC compares issuers exactly). */
export const normalizeIssuer = (issuer: string) => issuer.trim().replace(/\/+$/, "");

export interface Discovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  tokenAuthMethod: TokenAuthMethod;
  scopesSupported: string[];
  signingAlgorithms: string[];
}

/** Reads `<issuer>/.well-known/openid-configuration` and checks it names the same issuer. */
export async function discover(issuerInput: string, hasSecret: boolean): Promise<Discovery> {
  const issuer = normalizeIssuer(issuerInput);
  if (!isSecureUrl(issuer)) {
    throw new OidcError("INVALID_ISSUER", "The issuer must be an https:// URL");
  }
  let response: Response;
  try {
    response = await fetch(`${issuer}/.well-known/openid-configuration`, {
      headers: { Accept: "application/json" },
      redirect: "error",
    });
  } catch (error) {
    throw new OidcError(
      "DISCOVERY_FAILED",
      `Couldn't reach ${issuer}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) {
    throw new OidcError(
      "DISCOVERY_FAILED",
      `${issuer}/.well-known/openid-configuration answered ${response.status}`,
    );
  }
  let document: Record<string, unknown>;
  try {
    document = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new OidcError("DISCOVERY_FAILED", "The discovery document isn't JSON");
  }
  const text = (key: string) => (typeof document[key] === "string" ? document[key] : "");
  const list = (key: string) => {
    const value = document[key];
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  };
  if (normalizeIssuer(text("issuer")) !== issuer) {
    throw new OidcError(
      "DISCOVERY_FAILED",
      `The discovery document names the issuer "${text("issuer")}", not "${issuer}"`,
    );
  }
  for (const key of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) {
    if (!isSecureUrl(text(key))) {
      throw new OidcError("DISCOVERY_FAILED", `The discovery document has no valid ${key}`);
    }
  }
  const authMethods = list("token_endpoint_auth_methods_supported");
  // Defaults to client_secret_basic when the issuer doesn't say (OIDC Discovery §3).
  const tokenAuthMethod: TokenAuthMethod = !hasSecret
    ? "none"
    : authMethods.length === 0 || authMethods.includes("client_secret_basic")
      ? "client_secret_basic"
      : "client_secret_post";
  return {
    issuer: text("issuer"),
    authorizationEndpoint: text("authorization_endpoint"),
    tokenEndpoint: text("token_endpoint"),
    jwksUri: text("jwks_uri"),
    tokenAuthMethod,
    scopesSupported: list("scopes_supported"),
    signingAlgorithms: list("id_token_signing_alg_values_supported"),
  };
}

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The S256 PKCE challenge of `verifier` (RFC 7636 §4.2). */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/** Redeems the authorization code at the token endpoint and returns the id_token. */
export async function exchangeCode(args: {
  tokenEndpoint: string;
  tokenAuthMethod: TokenAuthMethod;
  clientId: string;
  clientSecret: string | undefined;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: args.code,
    redirect_uri: args.redirectUri,
    code_verifier: args.codeVerifier,
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (args.tokenAuthMethod === "client_secret_basic" && args.clientSecret !== undefined) {
    // RFC 6749 §2.3.1: both parts form-urlencoded before base64.
    const pair = `${encodeURIComponent(args.clientId)}:${encodeURIComponent(args.clientSecret)}`;
    headers.Authorization = `Basic ${btoa(pair)}`;
  } else {
    body.set("client_id", args.clientId);
    if (args.tokenAuthMethod === "client_secret_post" && args.clientSecret !== undefined) {
      body.set("client_secret", args.clientSecret);
    }
  }
  let response: Response;
  try {
    response = await fetch(args.tokenEndpoint, {
      method: "POST",
      headers,
      body,
      redirect: "error",
    });
  } catch (error) {
    throw new OidcError(
      "TOKEN_EXCHANGE_FAILED",
      `Token endpoint unreachable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new OidcError(
      "TOKEN_EXCHANGE_FAILED",
      `Token endpoint answered ${response.status}: ${String(payload.error ?? "")} ${String(payload.error_description ?? "")}`.trim(),
    );
  }
  if (typeof payload.id_token !== "string") {
    throw new OidcError("TOKEN_EXCHANGE_FAILED", "The token response has no id_token");
  }
  return payload.id_token;
}

/** Asymmetric algorithms only: an HMAC id_token would be keyed with the client secret. */
const ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "EdDSA",
];

/** The key set request of `jwtVerify`, refusing redirects like the other requests here. */
const fetchKeySet: FetchImplementation = (url, options) =>
  fetch(url, { ...options, redirect: "error" });

/**
 * Validates the id_token (OIDC Core §3.1.3.7): signature against the issuer's JWKS, `iss`,
 * `aud` (and `azp` when there are several audiences), `exp`/`iat`, and the request's `nonce`.
 * Then requires a verified email in one of the connection's domains.
 */
export async function verifyIdToken(
  idToken: string,
  expected: {
    issuer: string;
    clientId: string;
    jwksUri: string;
    nonce: string;
    domains: string[];
    trustEmail: boolean;
  },
): Promise<SsoIdentity> {
  let claims: Record<string, unknown>;
  try {
    const keySet = createRemoteJWKSet(new URL(expected.jwksUri), { [customFetch]: fetchKeySet });
    const verified = await jwtVerify(idToken, keySet, {
      issuer: expected.issuer,
      audience: expected.clientId,
      algorithms: ALGORITHMS,
      requiredClaims: ["sub", "iat", "exp"],
      clockTolerance: 60,
    });
    claims = verified.payload;
  } catch (error) {
    const reason =
      error instanceof joseErrors.JOSEError ? `${error.code}: ${error.message}` : String(error);
    throw new OidcError("INVALID_ID_TOKEN", `id_token rejected (${reason})`);
  }
  const audience = claims.aud;
  if (Array.isArray(audience) && audience.length > 1 && claims.azp !== expected.clientId) {
    throw new OidcError("INVALID_ID_TOKEN", "id_token has several audiences but another azp");
  }
  if (claims.nonce !== expected.nonce) {
    throw new OidcError("INVALID_ID_TOKEN", "id_token nonce doesn't match the sign-in request");
  }
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!email.includes("@")) {
    throw new OidcError("EMAIL_NOT_VERIFIED", "The IdP sent no email claim (ask for `email`)");
  }
  // Some IdPs send `"true"`; Entra ID sends no claim at all (then only trustEmail accepts it).
  const verifiedFlag = claims.email_verified;
  const emailVerified =
    verifiedFlag === true ||
    verifiedFlag === "true" ||
    (verifiedFlag === undefined && expected.trustEmail);
  if (!emailVerified) {
    throw new OidcError("EMAIL_NOT_VERIFIED", `The IdP didn't verify ${email}`);
  }
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (!expected.domains.includes(domain)) {
    throw new OidcError("DOMAIN_NOT_ALLOWED", `${domain} isn't one of the connection's domains`);
  }
  const text = (key: string) =>
    typeof claims[key] === "string" && claims[key] !== "" ? claims[key] : undefined;
  return {
    subject: String(claims.sub),
    email,
    ...(text("name") ? { name: text("name") } : {}),
    ...(text("preferred_username") ? { username: text("preferred_username") } : {}),
  };
}

/** The lowercased domain of an email address, or null when it isn't one. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return null;
  return email
    .slice(at + 1)
    .trim()
    .toLowerCase();
}
