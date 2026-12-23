import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "@zelto/core";
import type { RemoteSettings } from "@zelto/management";
import { afterEach, describe, expect, it } from "vitest";
import { blogSnapshot } from "../../core/src/__fixtures__/blog";
import { printConfig } from "./codegen";
import type { ZeltoConfig } from "./config";
import { loadConfig } from "./load";
import {
  planSettings,
  settingsToConfig,
  sha256Hex,
  validatorIdsOf,
  withValidatorIds,
} from "./settings";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true })));
});

async function load(source: string): Promise<ZeltoConfig> {
  const folder = await mkdtemp(join(tmpdir(), "zelto-settings-"));
  folders.push(folder);
  const path = join(folder, "zelto.config.ts");
  await writeFile(path, source);
  return await loadConfig(path);
}

const REVIEWER = "custom-11111111-2222-4333-8444-555555555555";

/** A live environment with something in every section. */
const live: RemoteSettings = {
  project: "demo",
  environment: "main",
  hashes: {
    locales: "h-locales",
    stages: "h-stages",
    roles: "h-roles",
    webhooks: "h-webhooks",
    workflows: "h-workflows",
    previewUrls: "h-preview",
    validators: "h-validators",
  },
  settings: {
    locales: {
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: ["en"] },
      ],
    },
    stages: [
      { apiId: "DRAFT", displayName: "Draft", color: "#64748b", system: true },
      { apiId: "PUBLISHED", displayName: "Published", color: "#16a34a", system: true },
      { apiId: "IN_REVIEW", displayName: "In review", color: "#d97706", system: false },
    ],
    roles: [
      {
        key: REVIEWER,
        name: "Reviewer",
        permissions: ["content:read", "content:update", "content:publish"],
        publishStages: ["IN_REVIEW"],
        contentRules: [
          {
            actions: ["update"],
            modelIds: ["mdl_post"],
            locales: ["de"],
            where: [{ fieldId: "fld_post_category", op: "eq", value: "news" }],
          },
        ],
        fieldAccess: [{ modelId: "mdl_post", fieldId: "fld_post_rating", access: "readOnly" }],
      },
    ],
    webhooks: [
      {
        id: "wh_1",
        name: "Deploy",
        url: "https://example.com/deploy",
        enabled: true,
        events: ["entry.publish", "entry.unpublish"],
        modelIds: ["mdl_post"],
        stages: ["PUBLISHED"],
        includePayload: false,
        secretSha256: sha256Hex("live-secret-value-123"),
      },
    ],
    workflows: [
      {
        id: "wf_1",
        name: "Editorial",
        modelIds: ["mdl_post"],
        overrideRoleKeys: ["owner"],
        steps: [
          {
            id: "wfs_aaaaaaaaaaaa",
            apiId: "DRAFT",
            name: "Draft",
            color: "#64748b",
            roleKeys: [],
            tokenIds: [],
            editable: true,
            publishStages: [],
          },
          {
            id: "wfs_bbbbbbbbbbbb",
            apiId: "APPROVED",
            name: "Approved",
            color: "#16a34a",
            roleKeys: [REVIEWER],
            tokenIds: ["tok_ci"],
            editable: false,
            returnToStepId: "wfs_aaaaaaaaaaaa",
            publishStages: ["PUBLISHED"],
          },
        ],
      },
    ],
    previewUrls: [
      { id: "pv_1", modelId: "mdl_post", name: "Site", template: "https://site.test/{slug}" },
    ],
    validators: [
      {
        id: "cvl_aaaaaaaaaaaa",
        name: "No shouting",
        source: "export const validate = (value: string) => value !== value.toUpperCase();",
        runOn: { draft: false, publish: true },
      },
    ],
  },
  systemRoles: ["owner", "admin", "developer", "editor", "contributor", "viewer"],
  tokens: [{ id: "tok_ci", name: "CI" }],
};

const plan = (config: ZeltoConfig, requireSecrets = false, env = {}) =>
  planSettings({ config, remote: live, snapshot: blogSnapshot, env, requireSecrets });

describe("settings as code", () => {
  it("pulls settings that plan no changes, naming everything by apiId", async () => {
    const source = printConfig(blogSnapshot, settingsToConfig(live, blogSnapshot));
    expect(source).toContain('models: ["Post"]');
    expect(source).toContain('where: [{ field: "category", op: "eq", value: "news" }]');
    expect(source).toContain('returnTo: "DRAFT"');
    const config = await load(source);
    expect(plan(config)).toMatchObject({ changes: [], lines: [], notes: [] });
  });

  it("adds a stage, keeps undeclared ones, and deletes them only when the section is pruned", async () => {
    const pulled = await load(printConfig(blogSnapshot, settingsToConfig(live, blogSnapshot)));
    const added = plan({
      ...pulled,
      stages: [...(pulled.stages ?? []), { apiId: "QA", color: "#2563EB" }],
    });
    expect(added.lines).toEqual(['+ stage QA "Qa" #2563eb']);
    expect(added.changes).toEqual([
      { section: "stages", action: "create", apiId: "QA", displayName: "Qa", color: "#2563eb" },
    ]);
    expect(added.base).toEqual({ stages: "h-stages" });
    expect(added.destructive).toEqual([]);

    // Only DRAFT and PUBLISHED declared: IN_REVIEW stays, unless stages are pruned.
    const subset = { stages: pulled.stages?.filter((stage) => stage.apiId !== "IN_REVIEW") };
    expect(plan(subset).changes).toEqual([]);
    const pruned = plan({ ...subset, prune: { stages: true } });
    expect(pruned.changes).toEqual([{ section: "stages", action: "remove", apiId: "IN_REVIEW" }]);
    expect(pruned.destructive).toEqual(["- stage IN_REVIEW (takes its entries out of it)"]);
  });

  it("orders stages as declared, keeping undeclared ones in place", () => {
    const result = plan({
      stages: [
        { apiId: "DRAFT", color: "#64748b" },
        { apiId: "IN_REVIEW", color: "#d97706" },
        { apiId: "PUBLISHED", color: "#16a34a" },
      ],
    });
    expect(result.changes).toEqual([
      { section: "stages", action: "reorder", apiIds: ["DRAFT", "IN_REVIEW", "PUBLISHED"] },
    ]);
    expect(() =>
      plan({
        stages: [
          { apiId: "PUBLISHED", color: "#16a34a" },
          { apiId: "DRAFT", color: "#64748b" },
        ],
      }),
    ).toThrow("DRAFT must stay the first stage");
  });

  it("creates a role and lets a workflow name it before it exists", () => {
    const result = plan({
      roles: [{ name: "Legal", permissions: ["content:read", "content:update"] }],
      workflows: [
        {
          name: "Legal review",
          models: ["Author"],
          overrideRoles: ["Legal", "owner"],
          steps: [
            { apiId: "DRAFT", color: "#64748b" },
            {
              apiId: "LEGAL",
              color: "#dc2626",
              roles: ["Legal"],
              editable: false,
              returnTo: "DRAFT",
            },
          ],
        },
      ],
    });
    const role = result.changes.find((change) => change.section === "roles");
    const workflow = result.changes.find((change) => change.section === "workflows");
    if (role?.action !== "create" || workflow?.action !== "create") throw new Error("missing");
    expect(role.key).toMatch(/^custom-[0-9a-f-]{36}$/);
    expect(workflow.overrideRoleKeys).toEqual([role.key, "owner"]);
    expect(workflow.modelIds).toEqual(["mdl_author"]);
    const [draft, legal] = workflow.steps;
    expect(legal).toMatchObject({ roleKeys: [role.key], returnToStepId: draft?.id });
    // Changes run creates first, in dependency order.
    expect(result.changes.map((change) => change.section)).toEqual(["roles", "workflows"]);
  });

  it("reads webhook secrets from env vars and never writes them into the config", async () => {
    const source = printConfig(blogSnapshot, settingsToConfig(live, blogSnapshot));
    expect(source).not.toContain("secret");
    const config: ZeltoConfig = {
      webhooks: [
        {
          id: "wh_1",
          name: "Deploy",
          url: "https://example.com/deploy",
          events: ["entry.publish", "entry.unpublish"],
          models: ["Post"],
          stages: ["PUBLISHED"],
          secretEnv: "DEPLOY_SECRET",
        },
      ],
    };
    // Unset: plan notes it, apply refuses.
    expect(plan(config).notes).toEqual([
      `webhook "Deploy": $DEPLOY_SECRET isn't set; its secret wasn't checked`,
    ]);
    expect(() => plan(config, true)).toThrow(ConfigError);
    // The same secret: nothing to do. Another: the update sends it.
    expect(plan(config, true, { DEPLOY_SECRET: "live-secret-value-123" }).changes).toEqual([]);
    const rotated = plan(config, true, { DEPLOY_SECRET: "a-new-secret-value-456" });
    expect(rotated.lines).toEqual([`~ webhook "Deploy": secret (from $DEPLOY_SECRET)`]);
    expect(rotated.changes).toEqual([
      expect.objectContaining({ action: "update", id: "wh_1", secret: "a-new-secret-value-456" }),
    ]);
  });

  it("compares webhooks a token sees only the origin of, and doesn't pull them", () => {
    const [webhook] = live.settings.webhooks;
    if (!webhook) throw new Error("no webhook");
    const { secretSha256: _secret, ...shown } = webhook;
    const remote = {
      ...live,
      settings: { ...live.settings, webhooks: [{ ...shown, url: "https://example.com" }] },
    };
    const planned = (url: string) =>
      planSettings({
        config: {
          webhooks: [
            {
              id: "wh_1",
              name: "Deploy",
              url,
              events: ["entry.publish", "entry.unpublish"],
              models: ["Post"],
              stages: ["PUBLISHED"],
            },
          ],
        },
        remote,
        snapshot: blogSnapshot,
        env: {},
        requireSecrets: false,
      });
    expect(planned("https://example.com/deploy")).toMatchObject({
      changes: [],
      notes: [expect.stringContaining("sees only its URL's origin")],
    });
    expect(planned("https://other.example.com/deploy").lines).toEqual([`~ webhook "Deploy": url`]);
    expect(settingsToConfig(remote, blogSnapshot)).not.toHaveProperty("webhooks");
    expect(settingsToConfig(live, blogSnapshot).webhooks).toHaveLength(1);
  });

  it("refers to models, fields, roles and tokens that must exist", () => {
    expect(() =>
      plan({ previewUrls: [{ model: "Page", name: "Site", template: "https://x.test" }] }),
    ).toThrow('previewUrls.Page.Site: no model "Page"');
    expect(() =>
      plan({
        roles: [
          {
            name: "R",
            permissions: ["content:read"],
            fieldAccess: [{ model: "Post", field: "nope", access: "hidden" }],
          },
        ],
      }),
    ).toThrow('no field "nope" in Post');
    expect(() =>
      plan({
        workflows: [
          {
            name: "W",
            models: ["Post"],
            steps: [{ apiId: "DRAFT", color: "#64748b", tokens: ["Missing"] }],
          },
        ],
      }),
    ).toThrow('no API token "Missing"');
  });

  it("creates, changes and prunes validators; fields name new ones by name", async () => {
    const pulled = await load(printConfig(blogSnapshot, settingsToConfig(live, blogSnapshot)));
    expect(pulled.validators).toEqual([
      {
        id: "cvl_aaaaaaaaaaaa",
        name: "No shouting",
        source: "export const validate = (value: string) => value !== value.toUpperCase();",
        runOn: { draft: false, publish: true },
      },
    ]);
    const validators = [
      { name: "No shouting", source: "export const validate = () => true" },
      { name: "ISBN", source: "export const validate = () => true", description: "Check digit" },
    ];
    const ids = validatorIdsOf(validators, live.settings.validators);
    const isbnId = ids.get("ISBN");
    expect(ids.get("No shouting")).toBe("cvl_aaaaaaaaaaaa");
    expect(isbnId).toMatch(/^cvl_[a-z0-9]{12}$/);

    const planned = planSettings({
      config: { validators, prune: { validators: true } },
      remote: live,
      snapshot: blogSnapshot,
      env: {},
      requireSecrets: false,
      validatorIds: ids,
    });
    expect(planned.changes).toEqual([
      {
        section: "validators",
        action: "update",
        id: "cvl_aaaaaaaaaaaa",
        name: "No shouting",
        source: "export const validate = () => true",
        runOn: { draft: true, publish: true },
      },
      {
        section: "validators",
        action: "create",
        id: isbnId,
        name: "ISBN",
        description: "Check digit",
        source: "export const validate = () => true",
        runOn: { draft: true, publish: true },
      },
    ]);
    expect(planned.lines).toEqual([
      '~ validator "No shouting": source, runOn',
      '+ validator "ISBN"',
    ]);
    expect(planned.base).toEqual({ validators: "h-validators" });

    const [post] = withValidatorIds(
      [
        {
          apiId: "Post",
          fields: [
            {
              apiId: "isbn",
              type: "string",
              validations: { custom: ["ISBN", "cvl_bbbbbbbbbbbb"] },
            },
          ],
        },
      ],
      ids,
    );
    expect(post?.fields[0]?.validations?.custom).toEqual([isbnId, "cvl_bbbbbbbbbbbb"]);

    const pruned = plan({ validators: [], prune: { validators: true } });
    expect(pruned.changes).toEqual([
      { section: "validators", action: "remove", id: "cvl_aaaaaaaaaaaa" },
    ]);
    expect(pruned.destructive).toEqual(['- validator "No shouting"']);
    expect(() =>
      validatorIdsOf([{ id: "nope", name: "X", source: "" }], live.settings.validators),
    ).toThrow("a validator id is cvl_");
  });

  it("keeps undeclared locales unless pruned, and plans the default locale", () => {
    const result = plan({
      locales: { default: "de", locales: [{ code: "de", displayName: "German", fallbacks: [] }] },
    });
    expect(result.lines).toEqual([
      "~ default locale: en → de",
      "~ locale de: fallbacks",
      "~ locale order: de, en",
    ]);
    const pruned = plan({
      locales: { default: "en", locales: [{ code: "en", displayName: "English" }] },
      prune: { locales: true },
    });
    expect(pruned.destructive).toEqual(["- locale de (refused while it has content)"]);
  });
});
