import { type Remote } from "./http.js";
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
    createdBy: {
        kind: "user" | "token";
        id: string;
        name: string | null;
    };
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
export declare const fetchViewer: (remote: Remote) => Promise<Viewer>;
/** The API tokens of the token's environment. Needs settings:read. */
export declare const listTokens: (remote: Remote) => Promise<ApiToken[]>;
/**
 * Creates a token on the caller's environment and returns its secret (shown only here). Needs
 * settings:write; the new token can't have a permission, stage or IP address the caller lacks,
 * and expires no later than it. One with content:publish reads DRAFT and can publish to at least
 * one of its stages.
 */
export declare const createToken: (remote: Remote, token: NewToken) => Promise<{
    token: string;
    apiToken: ApiToken;
}>;
/** Revokes a token of the environment that has no permission the caller lacks. */
export declare const revokeToken: (remote: Remote, id: string) => Promise<{
    id: string;
    revoked: true;
}>;
/** Replaces a token's IP allowlist; `[]` lets it be used from anywhere. Answers it normalized. */
export declare const setTokenIpAllowlist: (remote: Remote, id: string, ipAllowlist: string[]) => Promise<ApiToken>;
