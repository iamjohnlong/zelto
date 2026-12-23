/**
 * Which hosts a request to an address someone else chose may go to: public ones only. The
 * backend's guarded fetch (`lib/remoteFetch.ts`) and the CLI's asset downloads share these rules.
 */
/** Whether `host` is an IP address rather than a name. */
export declare function isIpLiteral(hostname: string): boolean;
/**
 * Why a host may not be fetched, or undefined when it may. Takes a URL's host name or an
 * address a name resolved to; a name that isn't obviously local passes here and is checked
 * again once resolved.
 */
export declare function blockedHostReason(hostname: string): string | undefined;
