import { call, post, type Remote } from "./http";

/** An API token as the management API lists it; never its secret. */
export interface ApiToken {
  id: string;
  name: string;
  /** The first characters of the secret, as the Studio shows them. */
  prefix: string;
  permissions: string[];
  stages: string[];
  /** The stages it may publish to now; empty when it can't publish. */
  publishStages: string[];
  /** The member, or the token, it was made by; `name` is null once they're gone. */
  createdBy: { kind: "user" | "token"; id: string; name: string | null };
  /** The custom role whose content rules and field access the token follows. */
  role: string | null;
  /** The environment alias the token follows. */
  alias: string | null;
  /** Addresses and CIDR ranges (IPv4, IPv6) the token may be used from; empty: anywhere. */
  ipAllowlist: string[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

/** The calling token, with its project and environment. */
export interface Viewer {
  project: string | null;
  environment: string;
  schemaVersion: number;
  token: ApiToken;
}

export interface NewToken {
  name: string;
  permissions: string[];
  stages: string[];
  /** ISO 8601; at most the caller's own expiry. */
  expiresAt?: string;
  /** A custom role's key. */
  role?: string;
  /** Defaults to the caller's own allowlist. */
  ipAllowlist?: string[];
}

export const fetchViewer = (remote: Remote) => call<Viewer>(remote, "/management/v1/viewer");

/** The API tokens of the token's environment. Needs settings:read. */
export const listTokens = async (remote: Remote) =>
  (await call<{ tokens: ApiToken[] }>(remote, "/management/v1/tokens")).tokens;

/**
 * Creates a token on the caller's environment and returns its secret (shown only here). Needs
 * settings:write; the new token can't have a permission, stage or IP address the caller lacks,
 * and expires no later than it. One with content:publish reads DRAFT and can publish to at least
 * one of its stages.
 */
export const createToken = (remote: Remote, token: NewToken) =>
  post<{ token: string; apiToken: ApiToken }>(remote, "tokens", token);

/** Revokes a token of the environment that has no permission the caller lacks. */
export const revokeToken = (remote: Remote, id: string) =>
  post<{ id: string; revoked: true }>(remote, "tokens/revoke", { id });

/** Replaces a token's IP allowlist; `[]` lets it be used from anywhere. Answers it normalized. */
export const setTokenIpAllowlist = (remote: Remote, id: string, ipAllowlist: string[]) =>
  post<ApiToken>(remote, "tokens/ip-allowlist", { id, ipAllowlist });
