import { APP_SCOPE_INFO, type AppScope } from "@zelto/app-sdk/manifest";
import { PERMISSION_INFO, type Permission } from "@zelto/core";
import { tDynamic } from "~/i18n";

/** A permission's name in the Studio's language (`@zelto/core` holds the English). */
export const permissionLabel = (permission: Permission) =>
  tDynamic("permission.label.", permission, PERMISSION_INFO[permission].label);

export const permissionDescription = (permission: Permission) =>
  tDynamic("permission.description.", permission, PERMISSION_INFO[permission].description);

/** What an app may do with a scope (`@zelto/app-sdk` holds the English). */
export const appScopeLabel = (scope: AppScope) =>
  tDynamic("appScope.label.", scope, APP_SCOPE_INFO[scope].label);

export const appScopeDescription = (scope: AppScope) =>
  tDynamic("appScope.description.", scope, APP_SCOPE_INFO[scope].description);

/**
 * A role's name as shown: the six system roles are named in the Studio's language; a custom
 * role keeps the name its project gave it.
 */
export const roleText = (name: string) => tDynamic("role.name.", name, name);
