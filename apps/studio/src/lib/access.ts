import type { Workspace } from "./workspace";

/**
 * What the person may do in the open project, as one string. The backend ends their preview and
 * app session tokens when their role changes, so the Studio keeps it with each token.
 */
export const accessKey = (workspace: {
  membership: Workspace["membership"];
  permissions: readonly string[];
}) => `${workspace.membership ?? ""}|${[...workspace.permissions].sort().join()}`;

/** A token kept in the browser, with the access it was made for. */
export interface KeptToken {
  token: string;
  expiresAt: number;
  access: string;
}

/** Whether a kept token still works: made for `access`, with more than `spareMs` left. */
export const isUsable = (kept: KeptToken, access: string, spareMs: number) =>
  kept.access === access && kept.expiresAt - spareMs > Date.now();
