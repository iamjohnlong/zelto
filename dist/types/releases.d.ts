import { type Remote } from "./http.js";
export interface Release {
    id: string;
    name: string;
    status: string;
    runAt: string | null;
    allowBatched: boolean;
    error: string | null;
    items: {
        entryId: string;
        action: string;
        stage: string;
        locales: string[] | null;
        status: string;
        error: string | null;
    }[];
    /**
     * How many items are in stages the token doesn't read, or on entries its role can't, and so
     * aren't in `items`.
     */
    hidden: number;
    /** Whether there are more items than one request looks at; `hidden` counts only those. */
    truncated: boolean;
}
export interface ScheduledAction {
    id: string;
    entryId: string;
    action: string;
    stage: string;
    locales: string[] | null;
    runAt: string;
    status: string;
}
/** The environment's releases. Needs content:read. */
export declare const listReleases: (remote: Remote) => Promise<Release[]>;
/** Pending scheduled publishes and unpublishes. Needs content:read. */
export declare const listSchedules: (remote: Remote) => Promise<ScheduledAction[]>;
/** Runs a release now, as the token. Needs content:publish. */
export declare const runRelease: (remote: Remote, releaseId: string) => Promise<{
    id: string;
    status: "running";
}>;
