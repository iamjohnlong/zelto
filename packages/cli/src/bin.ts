import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  ConfigError,
  describeOp,
  migrationValuesOf,
  planSchema,
  resolveConfig,
  SchemaError,
  type SchemaSnapshot,
} from "@zelto/core";
import {
  ApiError,
  applyPlan,
  applySettings,
  fetchSchema,
  fetchSettings,
  type Remote,
  type RemoteSettings,
  type SettingsChange,
  type SettingsSection,
} from "@zelto/management";
import { printConfig } from "./codegen";
import type { ZeltoConfig } from "./config";
import { ENV_USAGE, runEnv, runQueries } from "./environments";
import { LISTEN_USAGE, runListen } from "./listen";
import { loadConfig, loadMigration } from "./load";
import { httpMigrationApi, runMigration } from "./migrate";
import { keptConfig } from "./pullKeep";
import { runLint, runSchema, SCHEMA_USAGE } from "./schemaTools";
import {
  hasShortUrl,
  planSettings,
  settingsToConfig,
  validatorIdsOf,
  withValidatorIds,
} from "./settings";
import { remoteOf, runExport, runImport, TRANSFER_USAGE } from "./transfer";
import { runTranslations, TRANSLATIONS_USAGE } from "./translations";
import { runTypegen, TYPEGEN_USAGE } from "./typegen";

const USAGE = `Usage: zelto <command> [options]

Commands:
  pull     Write the environment's schema and settings to the config file
  plan     Show what apply would change
  apply    Change the environment's schema and settings to match the config file
  migrate  Run content migration scripts (see below)
  env      Environments and aliases: list, clone, promote, rollback, diff (see below)
  queries  Persisted queries: push, list (see below)
  export   Write the environment's schema and content as a bundle
  import   Import a bundle, or another CMS's export, into the environment
  lint     Check the schema's health (see below)
  schema   Import models from another environment or a template (see below)
  listen   Forward webhook events to a local URL while developing (see below)
  typegen  Write TypeScript types of the content and GraphQL operations (see below)
  translations  Export texts for translators as XLIFF or CSV, import translations (see below)

Options:
  --config <path>  The config file (default: zelto.config.ts)
  --url <url>      The deployment's HTTP actions URL (default: $ZELTO_URL)
  --token <token>  An API token for the environment (default: $ZELTO_TOKEN). Reading settings
                   needs settings:read; apply needs schema:write for the schema, settings:write
                   for settings and members:manage for roles
  --yes            Apply changes that delete or move content without asking
  --force          Let pull rewrite an existing config file's schema and settings; its other
                   sections (like typegen) are kept as written
  --help           Show this help

Migrations:
  zelto migrate <file.ts|dir>... [--dry-run] [--force] [--republish] [--batch <n>]
      Runs each migration (a directory: its .ts and .js files in name order) once per
      environment: an applied one is skipped unless --force, an interrupted one resumes.
      --dry-run prints every change and writes nothing. --republish publishes changed entries
      again where they were published with nothing else unpublished. The token needs
      content:read and content:update (content:create, content:publish for those helpers).
  zelto migrate --status
      The migrations run in the environment.

${ENV_USAGE}

${TRANSFER_USAGE}

${SCHEMA_USAGE}

${LISTEN_USAGE}

${TYPEGEN_USAGE}

${TRANSLATIONS_USAGE}`;

const SETTINGS_KEYS = [
  "locales",
  "stages",
  "roles",
  "webhooks",
  "workflows",
  "previewUrls",
  "validators",
] as const;

/** Asks to type the environment's name; false when nobody can answer or it's wrong. */
async function confirm(environment: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error("Refusing to delete or move content without --yes.");
    return false;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(`Type "${environment}" to apply anyway: `);
  prompt.close();
  if (answer.trim() === environment) return true;
  console.error("Not applied.");
  return false;
}

/** The environment's settings, or null when the token can't read them. */
async function settingsOrNull(remote: Remote): Promise<RemoteSettings | null> {
  try {
    return await fetchSettings(remote);
  } catch (error) {
    if (error instanceof ApiError && error.code === "FORBIDDEN") return null;
    throw error;
  }
}

async function configCommand(command: "pull" | "plan" | "apply", argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", default: "zelto.config.ts" },
      url: { type: "string" },
      token: { type: "string" },
      yes: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
    },
  });
  const remote = remoteOf(values);
  const configPath = resolve(values.config);
  const live = await fetchSchema(remote);
  const where = `${live.project ?? "project"}/${live.environment}`;

  if (command === "pull") {
    if (existsSync(configPath) && !values.force) {
      console.error(`${values.config} exists; pass --force to overwrite it.`);
      return 1;
    }
    const settings = await settingsOrNull(remote);
    // --force replaces what pull writes (the schema, and settings when it read them) and keeps
    // the rest of the file, like `typegen`, `prune`, or settings this token can't read.
    const withoutWebhooks = settings?.settings.webhooks.some(hasShortUrl) ?? false;
    const written = settings
      ? SETTINGS_KEYS.filter((key) => key !== "webhooks" || !withoutWebhooks)
      : [];
    const kept = existsSync(configPath)
      ? await keptConfig(
          values.config,
          await readFile(configPath, "utf8"),
          new Set(["models", "enumerations", "taxonomies", ...written]),
        )
      : undefined;
    await writeFile(
      configPath,
      printConfig(live.snapshot, settings ? settingsToConfig(settings, live.snapshot) : {}, kept),
    );
    console.log(
      `Wrote the schema${settings ? " and settings" : ""} of ${where} (schema version ${live.schemaVersion}) to ${values.config}.`,
    );
    if (!settings)
      console.log("The token can't read settings (settings:read), so they're left out.");
    if (withoutWebhooks) {
      console.log(
        "The token can't see webhooks' full URLs (settings:write), so webhooks are left out.",
      );
    }
    return 0;
  }

  const config: ZeltoConfig = await loadConfig(configPath);
  const managesSettings = SETTINGS_KEYS.some((key) => config[key] !== undefined);
  let settingsRemote: RemoteSettings | null = null;
  if (managesSettings) {
    settingsRemote = await settingsOrNull(remote);
    if (!settingsRemote) {
      console.error(
        `${values.config} declares settings, but the token can't read them: give it settings:read (settings:write to apply).`,
      );
      return 1;
    }
  }
  // Custom validators: fields may name them by name, the ones this plan creates too.
  const validatorIds =
    settingsRemote && config.validators
      ? validatorIdsOf(config.validators, settingsRemote.settings.validators)
      : undefined;
  let desired: SchemaSnapshot = live.snapshot;
  let schemaPlan = planSchema(live.snapshot, live.snapshot);
  if (config.models) {
    desired = resolveConfig(
      {
        models: validatorIds ? withValidatorIds(config.models, validatorIds) : config.models,
        enumerations: config.enumerations,
        taxonomies: config.taxonomies,
      },
      live.snapshot,
    );
    // Migration values (FS-05) ride on the ops that make fields required.
    schemaPlan = planSchema(
      live.snapshot,
      desired,
      migrationValuesOf({ models: config.models }, desired),
    );
  } else if (config.enumerations || config.taxonomies) {
    throw new ConfigError(
      config.enumerations ? "enumerations" : "taxonomies",
      "declare `models` too: the schema is managed as a whole",
    );
  }
  const settingsPlan = settingsRemote
    ? planSettings({
        config,
        remote: settingsRemote,
        snapshot: desired,
        env: process.env,
        requireSecrets: command === "apply",
        ...(validatorIds ? { validatorIds } : {}),
      })
    : null;

  const settingsLines = settingsPlan?.lines ?? [];
  for (const note of settingsPlan?.notes ?? []) console.log(`Note: ${note}`);
  if (schemaPlan.ops.length === 0 && settingsLines.length === 0) {
    console.log(`${where} already matches ${values.config}.`);
    return 0;
  }
  console.log(`Changes to ${where}:`);
  if (schemaPlan.ops.length > 0) {
    console.log(`Schema (version ${live.schemaVersion}):`);
    for (const op of schemaPlan.ops) console.log(`  ${describeOp(op, live.snapshot, desired)}`);
  }
  if (settingsLines.length > 0) {
    console.log("Settings:");
    for (const line of settingsLines) console.log(`  ${line}`);
  }
  const destructive = schemaPlan.destructive.length + (settingsPlan?.destructive.length ?? 0);
  if (destructive > 0) console.log(`\n${destructive} change(s) delete or move content.`);
  if (command === "plan") return 0;

  if (destructive > 0 && !values.yes && !(await confirm(live.environment))) return 1;
  // New and changed validators go first, so the schema can name them; removals go last, once
  // the schema no longer does.
  const isEarly = (change: SettingsChange) =>
    change.section === "validators" && change.action !== "remove";
  const validatorsFirst = (settingsPlan?.changes ?? []).filter(isEarly);
  const otherChanges = (settingsPlan?.changes ?? []).filter((change) => !isEarly(change));
  const base = { ...settingsPlan?.base };
  if (validatorsFirst.length > 0) {
    const applied = await applySettings(remote, {
      base: { validators: base.validators ?? "" },
      changes: validatorsFirst,
      confirm: false,
    });
    base.validators = applied.hashes.validators;
  }
  if (schemaPlan.ops.length > 0) {
    const result = await applyPlan(remote, {
      baseSchemaVersion: live.schemaVersion,
      ops: schemaPlan.ops,
      title: `Schema as code: ${schemaPlan.ops.length} change(s) from ${values.config}`,
      confirmDestructive: schemaPlan.destructive.length > 0,
    });
    console.log(`Applied the schema: ${where} is at schema version ${result.schemaVersion}.`);
  }
  if (otherChanges.length > 0) {
    const otherBase: Partial<Record<SettingsSection, string>> = {};
    for (const change of otherChanges) otherBase[change.section] = base[change.section];
    await applySettings(remote, {
      base: otherBase,
      changes: otherChanges,
      confirm: (settingsPlan?.destructive.length ?? 0) > 0,
    });
  }
  if (settingsPlan && settingsPlan.changes.length > 0) {
    console.log(`Applied ${settingsPlan.lines.length} settings change(s).`);
  }
  return 0;
}

/** The migration files among `paths`: directories expanded to their .ts and .js files. */
async function migrationFiles(paths: string[]): Promise<string[]> {
  const files: string[] = [];
  for (const path of paths) {
    if ((await stat(path)).isDirectory()) {
      const names = (await readdir(path))
        .filter((name) => /\.(ts|js|mjs)$/.test(name) && !name.endsWith(".d.ts"))
        .sort();
      files.push(...names.map((name) => join(path, name)));
    } else files.push(path);
  }
  return files;
}

async function migrateCommand(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      token: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      republish: { type: "boolean" },
      batch: { type: "string", default: "25" },
      status: { type: "boolean", default: false },
    },
  });
  const api = httpMigrationApi(remoteOf(values));
  if (values.status) {
    const { migrations } = await api.runs();
    for (const run of migrations) {
      const { seen, changed, failed } = run.counts;
      console.log(
        `${run.status.padEnd(9)} ${run.name}  ${run.appliedAt ?? run.startedAt}  ${seen} seen, ${changed} changed, ${failed} failed`,
      );
    }
    if (migrations.length === 0) console.log("No migrations have run in this environment.");
    return 0;
  }
  const files = await migrationFiles(positionals);
  if (files.length === 0) {
    console.error("Name the migration files to run (or a directory of them).");
    return 1;
  }
  let failed = 0;
  for (const file of files) {
    const migration = await loadMigration(resolve(file));
    const result = await runMigration(api, migration, {
      name: migration.name ?? basename(file, extname(file)),
      checksum: createHash("sha256")
        .update(await readFile(file))
        .digest("hex"),
      dryRun: values["dry-run"],
      force: values.force,
      republish: values.republish,
      batchSize: Number(values.batch) || 25,
      print: (line) => console.log(line),
    });
    failed += result.counts.failed;
  }
  return failed > 0 ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "help") {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  if (argv.includes("--help")) {
    console.log(
      command === "export" || command === "import"
        ? TRANSFER_USAGE
        : command === "env" || command === "queries"
          ? ENV_USAGE
          : command === "lint" || command === "schema"
            ? SCHEMA_USAGE
            : command === "listen"
              ? LISTEN_USAGE
              : command === "typegen"
                ? TYPEGEN_USAGE
                : command === "translations"
                  ? TRANSLATIONS_USAGE
                  : USAGE,
    );
    return 0;
  }
  switch (command) {
    case "export":
      return await runExport(rest);
    case "import":
      return await runImport(rest);
    case "pull":
    case "plan":
    case "apply":
      return await configCommand(command, rest);
    case "migrate":
      return await migrateCommand(rest);
    case "env":
      return await runEnv(rest);
    case "queries":
      return await runQueries(rest);
    case "lint":
      return await runLint(rest);
    case "schema":
      return await runSchema(rest);
    case "listen":
      return await runListen(rest);
    case "typegen":
      return await runTypegen(rest);
    case "translations":
      return await runTranslations(rest);
    default:
      console.error(`Unknown command "${command}".\n\n${USAGE}`);
      return 1;
  }
}

/** What went wrong, in a line or two: the API's or the config's words, not a stack trace. */
function explain(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "STALE_CHANGESET") {
      return "The schema or settings changed while planning. Run the command again.";
    }
    const issues = Array.isArray(error.details)
      ? `\n${error.details.map((issue) => `  ${JSON.stringify(issue)}`).join("\n")}`
      : "";
    return `${error.code}: ${error.message}${issues}`;
  }
  if (error instanceof SchemaError) {
    return `The config describes an invalid schema:\n${error.issues
      .map((issue) => `  ${issue.path}: ${issue.message}`)
      .join("\n")}`;
  }
  if (error instanceof ConfigError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(explain(error));
    process.exitCode = 1;
  },
);
