import type { ContentRule, FieldAccess } from "./_internal/core/index.js";
import { type Remote } from "./http.js";
/** Settings sections config as code manages, in the order changes are applied. */
export declare const SETTINGS_SECTIONS: readonly ["stages", "locales", "roles", "webhooks", "workflows", "previewUrls", "validators"];
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export interface RemoteLocale {
    code: string;
    displayName: string;
    fallbacks: string[];
}
export interface RemoteStage {
    apiId: string;
    displayName: string;
    color: string;
    system: boolean;
}
export interface RemoteRole {
    key: string;
    name: string;
    permissions: string[];
    publishStages?: string[];
    contentRules?: ContentRule[];
    fieldAccess?: FieldAccess[];
}
export interface RemoteWebhook {
    id: string;
    name: string;
    /** Only the URL's origin for tokens that may not change settings. */
    url: string;
    enabled: boolean;
    events: string[];
    modelIds: string[];
    stages: string[];
    includePayload: boolean;
    /** SHA-256 (hex) of the signing secret; only for tokens that may change settings. */
    secretSha256?: string;
}
export interface RemoteWorkflowStep {
    id: string;
    apiId: string;
    name: string;
    color: string;
    roleKeys: string[];
    tokenIds: string[];
    editable: boolean;
    returnToStepId?: string;
    publishStages: string[];
    /** Per-locale workflows: the locales the step applies to; absent: every locale. */
    locales?: string[];
}
export interface RemoteWorkflow {
    id: string;
    name: string;
    modelIds: string[];
    overrideRoleKeys: string[];
    steps: RemoteWorkflowStep[];
    /** The locales the workflow governs; absent: every locale (docs/WORKFLOWS.md). */
    locales?: string[];
    /** Whether each locale moves through the steps on its own. */
    perLocale?: boolean;
}
export interface RemotePreviewUrl {
    id: string;
    modelId: string;
    name: string;
    template: string;
}
/** A custom validator (docs/CUSTOM-VALIDATORS.md); its id is `cvl_` and 12 of a-z0-9. */
export interface RemoteValidator {
    id: string;
    name: string;
    description?: string;
    source: string;
    runOn: {
        draft: boolean;
        publish: boolean;
    };
}
/** The environment's settings (`GET /management/v1/settings`), with a hash per section. */
export interface RemoteSettings {
    project: string | null;
    environment: string;
    hashes: Record<SettingsSection, string>;
    settings: {
        locales: {
            defaultLocale: string;
            locales: RemoteLocale[];
        };
        stages: RemoteStage[];
        roles: RemoteRole[];
        webhooks: RemoteWebhook[];
        workflows: RemoteWorkflow[];
        previewUrls: RemotePreviewUrl[];
        validators: RemoteValidator[];
    };
    /** The project's system role keys (owner, editor…). */
    systemRoles: string[];
    /** The environment's API tokens, which workflow steps name. */
    tokens: {
        id: string;
        name: string;
    }[];
}
type RoleFields = Omit<RemoteRole, "contentRules" | "fieldAccess"> & {
    contentRules: ContentRule[];
    fieldAccess: FieldAccess[];
};
type WebhookFields = Omit<RemoteWebhook, "id" | "secretSha256"> & {
    secret?: string;
};
type WorkflowFields = Omit<RemoteWorkflow, "id">;
/** One change `zelto apply` sends; the server runs them in order, all or nothing. */
export type SettingsChange = {
    section: "locales";
    action: "set";
    defaultLocale: string;
    locales: RemoteLocale[];
} | ({
    section: "stages";
    action: "create" | "update";
} & Omit<RemoteStage, "system">) | {
    section: "stages";
    action: "reorder";
    apiIds: string[];
} | {
    section: "stages";
    action: "remove";
    apiId: string;
} | ({
    section: "roles";
    action: "create" | "update";
} & RoleFields) | {
    section: "roles";
    action: "remove";
    key: string;
} | ({
    section: "webhooks";
    action: "create";
} & WebhookFields) | ({
    section: "webhooks";
    action: "update";
    id: string;
} & WebhookFields) | {
    section: "webhooks";
    action: "remove";
    id: string;
} | ({
    section: "workflows";
    action: "create";
} & WorkflowFields) | ({
    section: "workflows";
    action: "update";
    id: string;
} & WorkflowFields) | {
    section: "workflows";
    action: "remove";
    id: string;
} | {
    section: "previewUrls";
    action: "create";
    modelId: string;
    name: string;
    template: string;
} | {
    section: "previewUrls";
    action: "update";
    id: string;
    name: string;
    template: string;
} | {
    section: "previewUrls";
    action: "remove";
    id: string;
} | ({
    section: "validators";
    action: "create" | "update";
} & RemoteValidator) | {
    section: "validators";
    action: "remove";
    id: string;
};
export declare const fetchSettings: (remote: Remote) => Promise<RemoteSettings>;
export declare const applySettings: (remote: Remote, plan: {
    base: Partial<Record<SettingsSection, string>>;
    changes: SettingsChange[];
    confirm: boolean;
}) => Promise<{
    applied: number;
    hashes: Record<SettingsSection, string>;
}>;
export {};
