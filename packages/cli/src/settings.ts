import { createHash, randomUUID } from "node:crypto";
import {
  ConfigError,
  type ContentRule,
  type FieldAccess,
  type FieldDef,
  isDeepEqual,
  type ModelDef,
  type ModelInput,
  newId,
  PERMISSIONS,
  type SchemaSnapshot,
  WEBHOOK_EVENTS,
  type WebhookEvent,
} from "@zelto/core";
import type {
  RemoteLocale,
  RemoteRole,
  RemoteSettings,
  RemoteStage,
  RemoteValidator,
  RemoteWebhook,
  RemoteWorkflow,
  RemoteWorkflowStep,
  SettingsChange,
  SettingsSection,
} from "@zelto/management";
import type {
  ContentRuleInput,
  LocalesInput,
  PreviewUrlInput,
  RoleInput,
  SettingsConfig,
  StageInput,
  ValidatorInput,
  WebhookInput,
  WorkflowInput,
  ZeltoConfig,
} from "./config";

/**
 * Config as code beyond the schema: the settings a config declares against the live ones.
 * `planSettings` turns them into the changes `apply` sends; `settingsToConfig` is `pull`.
 * Models, fields, stages, steps and roles are named in the config by apiId, name or key, and
 * become the stored ids here.
 */

export interface SettingsPlan {
  changes: SettingsChange[];
  /** One line per change: `+` adds, `~` changes, `-` deletes. */
  lines: string[];
  /** The hashes of the sections the changes touch, as read: the server refuses if they moved. */
  base: Partial<Record<SettingsSection, string>>;
  /** The lines that delete something; applying them needs confirmation. */
  destructive: string[];
  /** What the plan couldn't check, e.g. a webhook secret whose env var isn't set. */
  notes: string[];
}

export interface PlanSettingsOptions {
  config: ZeltoConfig;
  remote: RemoteSettings;
  /** The schema once the config's schema changes are applied: names resolve against it. */
  snapshot: SchemaSnapshot;
  /** Where `secretEnv` variables are read. */
  env: Record<string, string | undefined>;
  /** Fail on a `secretEnv` that isn't set (apply), rather than noting it (plan). */
  requireSecrets: boolean;
  /** The config's validators' ids, by name (`validatorIdsOf`); made here when absent. */
  validatorIds?: Map<string, string>;
}

const VALIDATOR_ID = /^cvl_[a-z0-9]{12}$/;

/**
 * The id of each validator the config declares, by its name: its `id`, the live validator of
 * that name, or a new one. The schema and the settings of a plan use the same ids, so fields can
 * name a validator the same plan creates.
 */
export function validatorIdsOf(
  declared: readonly ValidatorInput[],
  live: readonly RemoteValidator[],
): Map<string, string> {
  const ids = new Map<string, string>();
  for (const [index, input] of declared.entries()) {
    if (input.id !== undefined && !VALIDATOR_ID.test(input.id)) {
      throw new ConfigError(`validators[${index}].id`, "a validator id is cvl_ and 12 of a-z0-9");
    }
    const name = input.name.trim();
    const byName = live.find((item) => item.name.toLowerCase() === name.toLowerCase());
    ids.set(name, input.id ?? byName?.id ?? newId("cvl"));
  }
  return ids;
}

/** `models` with the validators their fields name by name (`validations.custom`) as ids. */
export function withValidatorIds(models: ModelInput[], ids: Map<string, string>): ModelInput[] {
  return models.map((model) => ({
    ...model,
    fields: model.fields.map((field) =>
      field.validations?.custom
        ? {
            ...field,
            validations: {
              ...field.validations,
              custom: field.validations.custom.map((name) => ids.get(name) ?? name),
            },
          }
        : field,
    ),
  }));
}

/** `IN_REVIEW` → "In review": the name a stage or step gets when the config leaves it out. */
export function humanizeUpperId(apiId: string): string {
  const words = apiId.toLowerCase().replace(/_+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

const quote = (value: unknown) => JSON.stringify(value);

/**
 * Whether the server shortened a webhook's URL to its origin, as it does for tokens that may not
 * change settings. Stored URLs always have a path, if only `/`.
 */
export const hasShortUrl = (webhook: RemoteWebhook) => webhook.url === new URL(webhook.url).origin;

/** The keys whose values differ between two objects of the same shape. */
function changedKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => !isDeepEqual(before[key] ?? null, after[key] ?? null));
}

/** Resolves the desired schema's model and field apiIds, failing on the config path. */
interface Names {
  /** `entries`: the model must have entries (not be a component). */
  model(apiId: string, path: string, entries?: boolean): ModelDef;
  field(owner: ModelDef, apiId: string, path: string): FieldDef;
}

function namesOf(snapshot: SchemaSnapshot): Names {
  return {
    model(apiId, path, entries = false) {
      const found = snapshot.models.find((candidate) => candidate.apiId === apiId);
      if (!found) throw new ConfigError(path, `no model "${apiId}"`);
      if (entries && found.kind === "component") {
        throw new ConfigError(path, `"${apiId}" is a component; it has no entries`);
      }
      return found;
    },
    field(owner, apiId, path) {
      const found = owner.fields.find((candidate) => candidate.apiId === apiId);
      if (!found) throw new ConfigError(path, `no field "${apiId}" in ${owner.apiId}`);
      return found;
    },
  };
}

/** Fails when two items share a key. */
function assertDistinct(keys: string[], path: string) {
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) throw new ConfigError(path, `"${key}" appears more than once`);
    seen.add(key);
  }
}

/** Orders `items` so the declared ones keep the slots they hold and take the declared order. */
function placeDeclared(items: string[], declared: string[]): string[] {
  const order = new Map(declared.map((item, index) => [item, index]));
  const slots = items
    .filter((item) => order.has(item))
    .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  return items.map((item) => (order.has(item) ? (slots.shift() ?? item) : item));
}

export function planSettings(options: PlanSettingsOptions): SettingsPlan {
  const { config, remote, snapshot } = options;
  const live = remote.settings;
  const prune = config.prune ?? {};
  const names = namesOf(snapshot);
  const changes: SettingsChange[] = [];
  const removals: SettingsChange[] = [];
  const lines: string[] = [];
  const removalLines: string[] = [];
  const notes: string[] = [];

  // Stages: creates and updates, removals (pruned), then the order.
  if (config.stages) {
    assertDistinct(
      config.stages.map((stage) => stage.apiId),
      "stages",
    );
    const declared = new Map(config.stages.map((stage) => [stage.apiId, stage]));
    const desiredOf = (input: StageInput) => ({
      apiId: input.apiId,
      displayName: input.displayName ?? humanizeUpperId(input.apiId),
      color: input.color.toLowerCase(),
    });
    for (const input of config.stages) {
      const desired = desiredOf(input);
      const current = live.stages.find((stage) => stage.apiId === input.apiId);
      if (!current) {
        changes.push({ section: "stages", action: "create", ...desired });
        lines.push(`+ stage ${desired.apiId} ${quote(desired.displayName)} ${desired.color}`);
        continue;
      }
      const before: Record<string, string> = {
        displayName: current.displayName,
        color: current.color.toLowerCase(),
      };
      const after: Record<string, string> = {
        displayName: desired.displayName,
        color: desired.color,
      };
      const keys = changedKeys(before, after);
      if (keys.length > 0) {
        changes.push({ section: "stages", action: "update", ...desired });
        lines.push(
          `~ stage ${desired.apiId}: ${keys
            .map((key) => `${key} ${quote(before[key])} → ${quote(after[key])}`)
            .join(", ")}`,
        );
      }
    }
    const kept: RemoteStage[] = [];
    for (const stage of live.stages) {
      if (declared.has(stage.apiId) || stage.system || !prune.stages) kept.push(stage);
      else {
        changes.push({ section: "stages", action: "remove", apiId: stage.apiId });
        const line = `- stage ${stage.apiId} (takes its entries out of it)`;
        lines.push(line);
        removalLines.push(line);
      }
    }
    const created = config.stages
      .filter((stage) => !live.stages.some((current) => current.apiId === stage.apiId))
      .map((stage) => stage.apiId);
    const after = [...kept.map((stage) => stage.apiId), ...created];
    const order = placeDeclared(
      after,
      config.stages.map((stage) => stage.apiId),
    );
    if (order[0] !== "DRAFT") throw new ConfigError("stages", "DRAFT must stay the first stage");
    if (!isDeepEqual(order, after)) {
      changes.push({ section: "stages", action: "reorder", apiIds: order });
      lines.push(`~ stage order: ${order.join(", ")}`);
    }
  }

  // Locales: the whole list is one setting.
  if (config.locales) {
    const input: LocalesInput = config.locales;
    assertDistinct(
      input.locales.map((locale) => locale.code),
      "locales",
    );
    const declared: RemoteLocale[] = input.locales.map((locale) => ({
      code: locale.code,
      displayName: locale.displayName ?? locale.code,
      fallbacks: locale.fallbacks ?? [],
    }));
    const kept = prune.locales
      ? []
      : live.locales.locales.filter((locale) => !declared.some((d) => d.code === locale.code));
    const locales = [...declared, ...kept];
    const desired = { defaultLocale: input.default, locales };
    if (!isDeepEqual(desired, live.locales)) {
      changes.push({ section: "locales", action: "set", ...desired });
      if (desired.defaultLocale !== live.locales.defaultLocale) {
        lines.push(`~ default locale: ${live.locales.defaultLocale} → ${desired.defaultLocale}`);
      }
      for (const locale of locales) {
        const current = live.locales.locales.find((candidate) => candidate.code === locale.code);
        if (!current) lines.push(`+ locale ${locale.code} ${quote(locale.displayName)}`);
        else {
          const keys = changedKeys({ ...current }, { ...locale });
          if (keys.length > 0) lines.push(`~ locale ${locale.code}: ${keys.join(", ")}`);
        }
      }
      for (const locale of live.locales.locales) {
        if (locales.some((candidate) => candidate.code === locale.code)) continue;
        const line = `- locale ${locale.code} (refused while it has content)`;
        lines.push(line);
        removalLines.push(line);
      }
      const order = locales
        .map((locale) => locale.code)
        .filter((code) => live.locales.locales.some((l) => l.code === code));
      const liveOrder = live.locales.locales
        .map((l) => l.code)
        .filter((code) => order.includes(code));
      if (!isDeepEqual(order, liveOrder))
        lines.push(`~ locale order: ${locales.map((l) => l.code).join(", ")}`);
    }
  }

  // Roles: matched by key, else by name. New roles get their key here, so workflows can name them.
  const roleKeys = new Map<string, string>();
  for (const role of live.roles) roleKeys.set(role.name.toLowerCase(), role.key);
  if (config.roles) {
    assertDistinct(
      config.roles.map((role) => role.name.toLowerCase()),
      "roles",
    );
    const matched = new Set<string>();
    for (const input of config.roles) {
      const path = `roles.${input.name}`;
      const current =
        live.roles.find((role) => input.key !== undefined && role.key === input.key) ??
        live.roles.find((role) => role.name.toLowerCase() === input.name.toLowerCase());
      const key = current?.key ?? input.key ?? `custom-${randomUUID()}`;
      roleKeys.set(input.name.toLowerCase(), key);
      const desired = desiredRole(input, key, names, path);
      if (!current) {
        changes.push({ section: "roles", action: "create", ...desired });
        lines.push(`+ role ${quote(desired.name)}: ${desired.permissions.join(", ")}`);
        continue;
      }
      matched.add(current.key);
      const before = {
        key: current.key,
        name: current.name,
        permissions: PERMISSIONS.filter((permission) => current.permissions.includes(permission)),
        publishStages: current.publishStages,
        contentRules: current.contentRules ?? [],
        fieldAccess: current.fieldAccess ?? [],
      };
      const keys = changedKeys(before, desired);
      if (keys.length > 0) {
        changes.push({ section: "roles", action: "update", ...desired });
        lines.push(`~ role ${quote(current.name)}: ${keys.join(", ")}`);
      }
    }
    if (prune.roles) {
      for (const role of live.roles.filter((candidate) => !matched.has(candidate.key))) {
        removals.push({ section: "roles", action: "remove", key: role.key });
        const line = `- role ${quote(role.name)}`;
        removalLines.push(line);
      }
    }
  }
  /** A role a workflow names: a system role's key, or a custom role's name. */
  const roleKey = (name: string, path: string) => {
    if (remote.systemRoles.includes(name)) return name;
    const key = roleKeys.get(name.toLowerCase());
    if (!key) throw new ConfigError(path, `no role "${name}"`);
    return key;
  };

  if (config.webhooks) {
    assertDistinct(
      config.webhooks.map((webhook) => webhook.name),
      "webhooks",
    );
    const matched = new Set<string>();
    for (const input of config.webhooks) {
      const path = `webhooks.${input.name}`;
      const current =
        live.webhooks.find((webhook) => input.id !== undefined && webhook.id === input.id) ??
        live.webhooks.find((webhook) => webhook.name === input.name);
      const desired = desiredWebhook(input, names, path);
      let secret: string | undefined;
      if (input.secretEnv !== undefined) {
        const value = options.env[input.secretEnv];
        if (value === undefined || value === "") {
          if (options.requireSecrets) {
            throw new ConfigError(path, `set $${input.secretEnv}, which holds its secret`);
          }
          notes.push(
            `webhook ${quote(input.name)}: $${input.secretEnv} isn't set; its secret wasn't checked`,
          );
        } else if (!current) secret = value;
        else if (current.secretSha256 === undefined) {
          notes.push(
            `webhook ${quote(input.name)}: the token can't read secrets; give it settings:write`,
          );
        } else if (current.secretSha256 !== sha256Hex(value)) secret = value;
      }
      if (!current) {
        changes.push({
          section: "webhooks",
          action: "create",
          ...desired,
          ...(secret === undefined ? {} : { secret }),
        });
        lines.push(
          `+ webhook ${quote(desired.name)} → ${desired.url} (${desired.events.join(", ")})`,
        );
        continue;
      }
      matched.add(current.id);
      const { id: _id, secretSha256: _secret, ...before } = current;
      if (hasShortUrl(current)) {
        notes.push(
          `webhook ${quote(input.name)}: the token sees only its URL's origin; give it settings:write to compare the rest`,
        );
        if (new URL(desired.url).origin === current.url) before.url = desired.url;
      }
      const keys = changedKeys(before, desired);
      if (secret !== undefined) keys.push(`secret (from $${input.secretEnv})`);
      if (keys.length > 0) {
        changes.push({
          section: "webhooks",
          action: "update",
          id: current.id,
          ...desired,
          ...(secret === undefined ? {} : { secret }),
        });
        lines.push(`~ webhook ${quote(current.name)}: ${keys.join(", ")}`);
      }
    }
    if (prune.webhooks) {
      for (const webhook of live.webhooks.filter((candidate) => !matched.has(candidate.id))) {
        removals.push({ section: "webhooks", action: "remove", id: webhook.id });
        removalLines.push(`- webhook ${quote(webhook.name)}`);
      }
    }
  }

  if (config.workflows) {
    assertDistinct(
      config.workflows.map((workflow) => workflow.name),
      "workflows",
    );
    const matched = new Set<string>();
    for (const input of config.workflows) {
      const path = `workflows.${input.name}`;
      const current =
        live.workflows.find((workflow) => input.id !== undefined && workflow.id === input.id) ??
        live.workflows.find((workflow) => workflow.name === input.name);
      const desired = desiredWorkflow(input, current, { names, roleKey, remote, path });
      if (!current) {
        changes.push({ section: "workflows", action: "create", ...desired });
        lines.push(
          `+ workflow ${quote(desired.name)}: ${desired.steps.map((step) => step.apiId).join(" → ")}`,
        );
        continue;
      }
      matched.add(current.id);
      const { id: _id, ...before } = current;
      const keys = changedKeys(before, desired);
      if (keys.length > 0) {
        changes.push({ section: "workflows", action: "update", id: current.id, ...desired });
        lines.push(`~ workflow ${quote(current.name)}: ${keys.join(", ")}`);
      }
    }
    if (prune.workflows) {
      for (const workflow of live.workflows.filter((candidate) => !matched.has(candidate.id))) {
        removals.push({ section: "workflows", action: "remove", id: workflow.id });
        removalLines.push(`- workflow ${quote(workflow.name)} (its models publish directly)`);
      }
    }
  }

  if (config.previewUrls) {
    assertDistinct(
      config.previewUrls.map((url) => `${url.model}/${url.name}`),
      "previewUrls",
    );
    const matched = new Set<string>();
    for (const input of config.previewUrls) {
      const path = `previewUrls.${input.model}.${input.name}`;
      const model = names.model(input.model, path, true);
      const desired = {
        modelId: model.id,
        name: input.name.trim(),
        template: input.template.trim(),
      };
      const byId = live.previewUrls.find((url) => input.id !== undefined && url.id === input.id);
      const current =
        byId?.modelId === model.id
          ? byId
          : live.previewUrls.find((url) => url.modelId === model.id && url.name === desired.name);
      const label = `${model.apiId} ${quote(desired.name)}`;
      if (!current) {
        changes.push({ section: "previewUrls", action: "create", ...desired });
        lines.push(`+ preview URL ${label}: ${desired.template}`);
        continue;
      }
      matched.add(current.id);
      const keys = changedKeys(
        { name: current.name, template: current.template },
        { name: desired.name, template: desired.template },
      );
      if (keys.length > 0) {
        changes.push({
          section: "previewUrls",
          action: "update",
          id: current.id,
          name: desired.name,
          template: desired.template,
        });
        lines.push(`~ preview URL ${label}: ${keys.join(", ")}`);
      }
    }
    if (prune.previewUrls) {
      for (const url of live.previewUrls.filter((candidate) => !matched.has(candidate.id))) {
        const model = snapshot.models.find((candidate) => candidate.id === url.modelId);
        removals.push({ section: "previewUrls", action: "remove", id: url.id });
        removalLines.push(`- preview URL ${model?.apiId ?? url.modelId} ${quote(url.name)}`);
      }
    }
  }

  if (config.validators) {
    assertDistinct(
      config.validators.map((input) => input.name.trim().toLowerCase()),
      "validators",
    );
    const ids = options.validatorIds ?? validatorIdsOf(config.validators, live.validators);
    const matched = new Set<string>();
    for (const input of config.validators) {
      const name = input.name.trim();
      const desired: RemoteValidator = {
        id: ids.get(name) ?? newId("cvl"),
        name,
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        source: input.source,
        runOn: input.runOn ?? { draft: true, publish: true },
      };
      const current = live.validators.find((item) => item.id === desired.id);
      if (!current) {
        changes.push({ section: "validators", action: "create", ...desired });
        lines.push(`+ validator ${quote(name)}`);
        continue;
      }
      matched.add(current.id);
      const keys = changedKeys({ ...current }, { ...desired });
      if (keys.length > 0) {
        changes.push({ section: "validators", action: "update", ...desired });
        lines.push(`~ validator ${quote(current.name)}: ${keys.join(", ")}`);
      }
    }
    if (prune.validators) {
      for (const validator of live.validators.filter((item) => !matched.has(item.id))) {
        removals.push({ section: "validators", action: "remove", id: validator.id });
        removalLines.push(`- validator ${quote(validator.name)}`);
      }
    }
  }

  // Deletions last, the things that refer to others first.
  const order: SettingsSection[] = ["previewUrls", "workflows", "webhooks", "roles", "validators"];
  const sortedRemovals = order.flatMap((section) =>
    removals.filter((change) => change.section === section),
  );
  const allChanges = [...changes, ...sortedRemovals];
  const removalOnlyLines = removalLines.filter((line) => !lines.includes(line));
  const base: Partial<Record<SettingsSection, string>> = {};
  for (const change of allChanges) base[change.section] = remote.hashes[change.section];
  return {
    changes: allChanges,
    lines: [...lines, ...removalOnlyLines],
    base,
    destructive: removalLines,
    notes,
  };
}

/** A role as the server stores it, from its config. */
function desiredRole(input: RoleInput, key: string, names: Names, path: string) {
  const permissions = PERMISSIONS.filter((permission) => input.permissions.includes(permission));
  const unknown = input.permissions.filter((permission) => !PERMISSIONS.includes(permission));
  if (unknown.length > 0) throw new ConfigError(path, `unknown permissions: ${unknown.join(", ")}`);
  const contentRules: ContentRule[] = (input.contentRules ?? []).map((rule, index) =>
    desiredRule(rule, names, `${path}.contentRules[${index}]`),
  );
  const fieldAccess: FieldAccess[] = (input.fieldAccess ?? []).map((entry, index) => {
    const at = `${path}.fieldAccess[${index}]`;
    const model = names.model(entry.model, at);
    return {
      modelId: model.id,
      fieldId: names.field(model, entry.field, at).id,
      access: entry.access,
    };
  });
  return {
    key,
    name: input.name.trim(),
    permissions,
    // A role that can't publish has no stage limit.
    ...(input.publishStages && permissions.includes("content:publish")
      ? { publishStages: [...new Set(input.publishStages)] }
      : {}),
    contentRules,
    fieldAccess,
  };
}

function desiredRule(rule: ContentRuleInput, names: Names, path: string): ContentRule {
  const models = rule.models?.map((apiId) => names.model(apiId, path));
  const where = rule.where ?? [];
  if (where.length > 0 && models?.length !== 1) {
    throw new ConfigError(path, "a rule with `where` names exactly one model");
  }
  const model = models?.[0];
  return {
    actions: [...new Set(rule.actions)],
    ...(models ? { modelIds: [...new Set(models.map((m) => m.id))] } : {}),
    ...(rule.locales ? { locales: [...new Set(rule.locales)] } : {}),
    ...(rule.stages ? { stages: [...new Set(rule.stages)] } : {}),
    ...(rule.environments ? { environments: [...new Set(rule.environments)] } : {}),
    ...(where.length > 0 && model
      ? {
          where: where.map((condition) => ({
            fieldId: names.field(model, condition.field, path).id,
            op: condition.op,
            value: condition.value,
          })),
        }
      : {}),
  };
}

function desiredWebhook(input: WebhookInput, names: Names, path: string) {
  let url: string;
  try {
    url = new URL(input.url.trim()).toString();
  } catch {
    throw new ConfigError(path, `"${input.url}" isn't a URL`);
  }
  return {
    name: input.name.trim(),
    url,
    enabled: input.enabled ?? true,
    events: [...new Set(input.events)],
    modelIds: (input.models ?? []).map((apiId) => names.model(apiId, path, true).id),
    stages: input.stages ?? [],
    includePayload: input.includePayload ?? false,
  } satisfies Omit<RemoteWebhook, "id" | "secretSha256">;
}

function desiredWorkflow(
  input: WorkflowInput,
  current: RemoteWorkflow | undefined,
  context: {
    names: Names;
    roleKey: (name: string, path: string) => string;
    remote: RemoteSettings;
    path: string;
  },
): Omit<RemoteWorkflow, "id"> {
  const { names, roleKey, remote, path } = context;
  assertDistinct(
    input.steps.map((step) => step.apiId),
    `${path}.steps`,
  );
  const withIds = input.steps.map((step) => ({
    step,
    id:
      step.id ??
      current?.steps.find((candidate) => candidate.apiId === step.apiId)?.id ??
      newId("wfs"),
  }));
  const steps = withIds.map(({ step, id }): RemoteWorkflowStep => {
    const at = `${path}.steps.${step.apiId}`;
    const returnTo =
      step.returnTo === undefined
        ? undefined
        : withIds.find((candidate) => candidate.step.apiId === step.returnTo)?.id;
    if (step.returnTo !== undefined && returnTo === undefined) {
      throw new ConfigError(at, `no step "${step.returnTo}" to return to`);
    }
    return {
      id,
      apiId: step.apiId,
      name: (step.name ?? humanizeUpperId(step.apiId)).trim(),
      color: step.color,
      roleKeys: [...new Set((step.roles ?? []).map((role) => roleKey(role, at)))],
      tokenIds: [
        ...new Set(
          (step.tokens ?? []).map((name) => {
            const token = remote.tokens.find((candidate) => candidate.name === name);
            if (!token) throw new ConfigError(at, `no API token "${name}" in this environment`);
            return token.id;
          }),
        ),
      ],
      editable: step.editable ?? true,
      ...(returnTo === undefined ? {} : { returnToStepId: returnTo }),
      publishStages: [...new Set(step.publishStages ?? [])],
      ...(step.locales ? { locales: [...new Set(step.locales)] } : {}),
    };
  });
  return {
    name: input.name.trim(),
    modelIds: [...new Set(input.models.map((apiId) => names.model(apiId, path, true).id))],
    overrideRoleKeys: [...new Set((input.overrideRoles ?? []).map((role) => roleKey(role, path)))],
    steps,
    ...(input.locales ? { locales: [...new Set(input.locales)] } : {}),
    ...(input.perLocale ? { perLocale: true } : {}),
  };
}

/**
 * `pull`: the config sections that describe the live settings, named by apiId. Defaults are left
 * out; webhook secrets can't be (write `secretEnv` by hand). Webhooks are left out as a section
 * when the token can't see their full URLs.
 */
export function settingsToConfig(remote: RemoteSettings, snapshot: SchemaSnapshot): SettingsConfig {
  const validators = remote.settings.validators.map(
    ({ id, name, description, source, runOn }): ValidatorInput => ({
      id,
      name,
      ...(description ? { description } : {}),
      source,
      ...(runOn.draft && runOn.publish ? {} : { runOn }),
    }),
  );
  const live = remote.settings;
  const model = (id: string) => snapshot.models.find((candidate) => candidate.id === id);
  const modelApiId = (id: string) => model(id)?.apiId ?? id;
  const fieldApiId = (modelId: string, fieldId: string) =>
    model(modelId)?.fields.find((field) => field.id === fieldId)?.apiId ?? fieldId;
  const roleName = (key: string) =>
    remote.systemRoles.includes(key)
      ? key
      : (live.roles.find((role) => role.key === key)?.name ?? key);
  const tokenName = (id: string) => remote.tokens.find((token) => token.id === id)?.name ?? id;
  return {
    locales: {
      default: live.locales.defaultLocale,
      locales: live.locales.locales.map((locale) => ({
        code: locale.code,
        ...(locale.displayName !== locale.code ? { displayName: locale.displayName } : {}),
        ...(locale.fallbacks.length > 0 ? { fallbacks: locale.fallbacks } : {}),
      })),
    },
    stages: live.stages.map((stage) => ({
      apiId: stage.apiId,
      ...(stage.displayName !== humanizeUpperId(stage.apiId)
        ? { displayName: stage.displayName }
        : {}),
      color: stage.color,
    })),
    roles: live.roles.map(
      (role: RemoteRole): RoleInput => ({
        key: role.key,
        name: role.name,
        permissions: PERMISSIONS.filter((permission) => role.permissions.includes(permission)),
        ...(role.publishStages ? { publishStages: role.publishStages } : {}),
        ...(role.contentRules?.length
          ? {
              contentRules: role.contentRules.map((rule) => ({
                actions: rule.actions,
                ...(rule.modelIds ? { models: rule.modelIds.map(modelApiId) } : {}),
                ...(rule.locales ? { locales: rule.locales } : {}),
                ...(rule.stages ? { stages: rule.stages } : {}),
                ...(rule.environments ? { environments: rule.environments } : {}),
                ...(rule.where?.length
                  ? {
                      where: rule.where.map((condition) => ({
                        field: fieldApiId(rule.modelIds?.[0] ?? "", condition.fieldId),
                        op: condition.op,
                        value: condition.value,
                      })),
                    }
                  : {}),
              })),
            }
          : {}),
        ...(role.fieldAccess?.length
          ? {
              fieldAccess: role.fieldAccess.map((entry) => ({
                model: modelApiId(entry.modelId),
                field: fieldApiId(entry.modelId, entry.fieldId),
                access: entry.access,
              })),
            }
          : {}),
      }),
    ),
    ...(live.webhooks.some(hasShortUrl)
      ? {}
      : {
          webhooks: live.webhooks.map(
            (webhook): WebhookInput => ({
              id: webhook.id,
              name: webhook.name,
              url: webhook.url,
              ...(webhook.enabled ? {} : { enabled: false }),
              events: webhook.events.filter((event): event is WebhookEvent =>
                WEBHOOK_EVENTS.some((known) => known === event),
              ),
              ...(webhook.modelIds.length > 0 ? { models: webhook.modelIds.map(modelApiId) } : {}),
              ...(webhook.stages.length > 0 ? { stages: webhook.stages } : {}),
              ...(webhook.includePayload ? { includePayload: true } : {}),
            }),
          ),
        }),
    workflows: live.workflows.map(
      (workflow): WorkflowInput => ({
        id: workflow.id,
        name: workflow.name,
        models: workflow.modelIds.map(modelApiId),
        ...(workflow.overrideRoleKeys.length > 0
          ? { overrideRoles: workflow.overrideRoleKeys.map(roleName) }
          : {}),
        steps: workflow.steps.map((step) => ({
          id: step.id,
          apiId: step.apiId,
          ...(step.name !== humanizeUpperId(step.apiId) ? { name: step.name } : {}),
          color: step.color,
          ...(step.roleKeys.length > 0 ? { roles: step.roleKeys.map(roleName) } : {}),
          ...(step.tokenIds.length > 0 ? { tokens: step.tokenIds.map(tokenName) } : {}),
          ...(step.editable ? {} : { editable: false }),
          ...(step.returnToStepId
            ? {
                returnTo:
                  workflow.steps.find((candidate) => candidate.id === step.returnToStepId)?.apiId ??
                  step.returnToStepId,
              }
            : {}),
          ...(step.publishStages.length > 0 ? { publishStages: step.publishStages } : {}),
          ...(step.locales ? { locales: step.locales } : {}),
        })),
        ...(workflow.locales ? { locales: workflow.locales } : {}),
        ...(workflow.perLocale ? { perLocale: true } : {}),
      }),
    ),
    previewUrls: live.previewUrls.map(
      (url): PreviewUrlInput => ({
        id: url.id,
        model: modelApiId(url.modelId),
        name: url.name,
        template: url.template,
      }),
    ),
    ...(validators.length > 0 ? { validators } : {}),
  };
}
