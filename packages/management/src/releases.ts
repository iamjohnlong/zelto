import { call, post, type Remote } from "./http";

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
export const listReleases = async (remote: Remote) =>
  (await call<{ releases: Release[] }>(remote, "/management/v1/releases")).releases;

/** Pending scheduled publishes and unpublishes. Needs content:read. */
export const listSchedules = async (remote: Remote) =>
  (await call<{ schedules: ScheduledAction[] }>(remote, "/management/v1/schedules")).schedules;

/** Runs a release now, as the token. Needs content:publish. */
export const runRelease = (remote: Remote, releaseId: string) =>
  post<{ id: string; status: "running" }>(remote, "releases/run", { releaseId });
