import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { describeOp, validateEntryData } from "@zelto/core";
import {
  addAssetFile,
  type Bundle,
  type BundleAsset,
  type BundleEntry,
  bundleLocaleView,
  finalizeAssetFiles,
  IMPORT_SOURCES,
  type ImportResult,
  importContentful,
  importHygraph,
  importPayload,
  importSanity,
  importStrapi,
  importWordPress,
  isImportSource,
  makeManifest,
  mergeSchemas,
  NEUTRAL_LOCALE,
  orderTerms,
  withBundleItemIds,
} from "@zelto/importers";
import { applyPlan, fetchSchema, type Remote } from "@zelto/management";
import { readBundlePath, untarGz, writeBundlePath } from "./bundleIo";
import { DownloadError, type DownloadOptions, download } from "./download";
import {
  exportAssets,
  exportEntries,
  exportTerms,
  fetchExportHeader,
  type ImportEntryResult,
  importEntries,
  importSegments,
  importTerms,
  lookupAssets,
  uploadAsset,
} from "./transferApi";

export const TRANSFER_USAGE = `Export and import:
  zelto export --out <bundle.zip|dir> [--no-assets]
      Writes the token's environment (schema, locales, taxonomy terms, entries in the token's
      stages with their place in hierarchies, assets) as a bundle. The token needs content:read.
  zelto import <bundle.zip|dir> [--project <slug>] [--env <apiId>] [--dry-run] [--yes]
      Adds the bundle's models, fields and taxonomies to the token's environment, then its
      assets, taxonomy terms (matched by apiId) and entries. Importing the same bundle again
      resumes: what was imported is skipped. The token needs schema:write and every content
      permission.
  zelto import --from <source> [<file>] [options]
      Converts another CMS's export and imports it; with --out, only writes the bundle.
      Sources: ${Object.entries(IMPORT_SOURCES)
        .filter(([source]) => source !== "json")
        .map(([source]) => source)
        .join(", ")}.

Import options:
  --project, --env       Refuse unless the token's environment is this project/environment
  --dry-run              Show the changes and check the entries; change nothing
  --yes                  Import without asking
  --locale <from=to>     Import the bundle's locale <from> as <to> (repeatable)
  --batch <n>            Entries per request (default 25)
  --out <path>           With --from: write the converted bundle instead of importing
  --allow-private-assets Also download asset files from this machine or a private network;
                         without it, only from public addresses
  --source-url <url>     strapi, hygraph, payload: the source's server or Content API endpoint
  --source-token <t>     Its token (payload: the Authorization value, e.g. "users API-Key …")
  --payload-config <f>   payload: the config's collections and globals as JSON
  --source-locale <code> wordpress, sanity: the locale the content is in (default en)
  --taxonomies enum      wordpress: categories and tags as enumerations instead of models`;

const encoder = new TextEncoder();

/** The deployment and token: `--url`/`--token`, else $ZELTO_URL/$ZELTO_TOKEN. */
export function remoteOf(values: { url?: string | undefined; token?: string | undefined }): Remote {
  const url = values.url ?? process.env.ZELTO_URL;
  const token = values.token ?? process.env.ZELTO_TOKEN;
  if (!url || !token) {
    throw new Error(
      "Set the deployment URL and a token: --url and --token, or ZELTO_URL and ZELTO_TOKEN.",
    );
  }
  return { url, token };
}

/** The largest file an import takes: the backend's limit for files in Convex storage. */
const MAX_ASSET_BYTES = 100 * 1024 * 1024;

/** Downloads asset files, keeping why each failed one did. */
function assetDownloads(options: DownloadOptions) {
  const failures: string[] = [];
  let refused = false;
  return {
    /** The asset's file; null when it can't be had. */
    async fetch(asset: BundleAsset, url: string): Promise<Uint8Array | null> {
      try {
        return await download(url, options);
      } catch (error) {
        if (!(error instanceof DownloadError)) throw error;
        failures.push(`${asset.fileName}: ${error.message}`);
        refused ||= error.refused;
        return null;
      }
    },
    report(log: (line: string) => void): void {
      for (const failure of failures.slice(0, 20)) log(`  ${failure}`);
      if (failures.length > 20) log(`  … and ${failures.length - 20} more`);
      if (refused) {
        log(
          "Asset files aren't downloaded from this machine or a private network. If you trust where this export comes from, run it again with --allow-private-assets.",
        );
      }
    },
  };
}

/** Puts each asset's file in the bundle, downloading the ones it only has URLs for. */
async function embedAssetFiles(
  bundle: Bundle,
  options: DownloadOptions,
  log: (line: string) => void,
): Promise<void> {
  await finalizeAssetFiles(bundle);
  const downloads = assetDownloads(options);
  let missing = 0;
  for (const asset of bundle.assets) {
    if (asset.file || !asset.url) continue;
    const bytes = await downloads.fetch(asset, asset.url);
    if (!bytes) {
      missing++;
      continue;
    }
    await addAssetFile(bundle, asset, bytes);
    delete asset.url;
  }
  if (missing > 0)
    log(`${missing} asset file(s) couldn't be downloaded; their URLs stay in the bundle.`);
  downloads.report(log);
}

export async function runExport(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" },
      "no-assets": { type: "boolean", default: false },
      url: { type: "string" },
      token: { type: "string" },
    },
  });
  if (!values.out) {
    console.error("Say where to write the bundle: --out ./bundle.zip");
    return 1;
  }
  const remote = remoteOf(values);
  const header = await fetchExportHeader(remote);
  const where = `${header.project ?? "project"}/${header.environment}`;
  console.log(
    `Exporting ${where} (schema version ${header.schemaVersion}, stages ${header.stages.join(", ")})…`,
  );
  const entries = await exportEntries(remote, (count) =>
    process.stdout.write(`\r  ${count} entries`),
  );
  process.stdout.write("\n");
  const assets: BundleAsset[] = await exportAssets(remote);
  const terms = await exportTerms(remote);
  const bundle: Bundle = {
    manifest: makeManifest(
      {
        kind: "zelto",
        id: `zelto:${where}`,
        ...(header.project ? { project: header.project } : {}),
        environment: header.environment,
        schemaVersion: header.schemaVersion,
      },
      { schema: header.snapshot, entries, assets, terms },
    ),
    schema: header.snapshot,
    environment: header.settings,
    entries,
    assets,
    terms,
    files: {},
  };
  // The URLs come from the deployment being exported, which may well run on this machine.
  if (!values["no-assets"]) {
    await embedAssetFiles(bundle, { allowPrivate: true }, (line) => console.log(line));
  }
  await writeBundlePath(values.out, bundle);
  console.log(
    `Wrote ${entries.length} entries, ${assets.length} assets, ${terms.length} taxonomy terms and ${header.snapshot.models.length} models to ${values.out}.`,
  );
  return 0;
}

/** Converts another CMS's export with its importer. */
async function convert(
  source: string,
  file: string | undefined,
  values: Record<string, string | boolean | string[] | undefined>,
): Promise<ImportResult> {
  const text = async () => {
    if (!file)
      throw new Error(`Give the ${source} export's file: zelto import --from ${source} <file>`);
    return await readFile(file, "utf8");
  };
  const sourceUrl = typeof values["source-url"] === "string" ? values["source-url"] : undefined;
  const sourceToken =
    typeof values["source-token"] === "string" ? values["source-token"] : undefined;
  const sourceLocale =
    typeof values["source-locale"] === "string" ? values["source-locale"] : undefined;
  const needUrl = () => {
    if (!sourceUrl) throw new Error(`Give the ${source} server: --source-url`);
    return sourceUrl;
  };
  switch (source) {
    case "contentful":
      return importContentful(JSON.parse(await text()));
    case "wordpress":
      return importWordPress(await text(), {
        ...(sourceLocale ? { locale: sourceLocale } : {}),
        ...(values.taxonomies === "enum" ? { taxonomies: "enum" as const } : {}),
      });
    case "sanity": {
      if (file?.endsWith(".tar.gz") || file?.endsWith(".tgz")) {
        const files = untarGz(await readFile(file));
        const ndjson = files["data.ndjson"];
        if (!ndjson) throw new Error("The Sanity export has no data.ndjson");
        return importSanity(new TextDecoder().decode(ndjson), {
          files,
          ...(sourceLocale ? { locale: sourceLocale } : {}),
        });
      }
      return importSanity(await text(), sourceLocale ? { locale: sourceLocale } : {});
    }
    case "strapi":
      return await importStrapi({ url: needUrl(), token: sourceToken ?? "" });
    case "hygraph":
      return await importHygraph({
        endpoint: needUrl(),
        ...(sourceToken ? { token: sourceToken } : {}),
      });
    case "payload": {
      const configPath = values["payload-config"];
      if (typeof configPath !== "string")
        throw new Error("Give the Payload config as JSON: --payload-config");
      const config: unknown = JSON.parse(await readFile(configPath, "utf8"));
      return await importPayload({
        config,
        ...(file ? { dump: JSON.parse(await text()) } : { url: needUrl() }),
        ...(sourceToken ? { token: sourceToken } : {}),
      });
    }
    default:
      throw new Error(`Unknown source "${source}"`);
  }
}

/** Splits entries into batches of at most `size` entries and about 1.5 MB of JSON. */
function batches(entries: BundleEntry[], size: number): BundleEntry[][] {
  const result: BundleEntry[][] = [];
  let current: BundleEntry[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const entryBytes = encoder.encode(JSON.stringify(entry)).byteLength;
    if (current.length > 0 && (current.length >= size || bytes + entryBytes > 1_500_000)) {
      result.push(current);
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += entryBytes;
  }
  if (current.length > 0) result.push(current);
  return result;
}

/** Base64 SHA-256, as Convex storage keeps it. */
async function sha256Base64(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Buffer.from(digest).toString("base64");
}

/** What the import would do: problems the entries would run into, by entry. */
function checkEntries(bundle: Bundle, snapshot: Bundle["schema"]): string[] {
  const problems: string[] = [];
  for (const entry of bundle.entries) {
    const model = snapshot.models.find(
      (candidate) => candidate.apiId === entry.model && candidate.kind !== "component",
    );
    if (!model) {
      problems.push(`${entry.id}: there's no model "${entry.model}"`);
      continue;
    }
    // Each locale as the import writes it: its own view, shared components' structure included.
    for (const [stage, documents] of Object.entries(withBundleItemIds(snapshot, entry).documents)) {
      const codes = Object.keys(documents).filter((locale) => locale !== NEUTRAL_LOCALE);
      const defaultLocale = bundle.environment.defaultLocale;
      const primary = codes.includes(defaultLocale) ? defaultLocale : (codes[0] ?? defaultLocale);
      for (const locale of codes.length > 0 ? codes : [primary]) {
        const result = validateEntryData(
          model,
          snapshot,
          bundleLocaleView(snapshot, model, documents, locale, primary),
          { mode: stage === "DRAFT" ? "draft" : "publish" },
        );
        if (!result.ok) {
          const [first] = result.errors;
          problems.push(
            `${entry.id} (${stage}${codes.length > 0 ? `, ${locale}` : ""}): ${first?.path}: ${first?.message}`,
          );
        }
      }
    }
  }
  return problems;
}

export async function runImport(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      from: { type: "string" },
      out: { type: "string" },
      project: { type: "string" },
      env: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      locale: { type: "string", multiple: true, default: [] },
      batch: { type: "string", default: "25" },
      "allow-private-assets": { type: "boolean", default: false },
      "source-url": { type: "string" },
      "source-token": { type: "string" },
      "source-locale": { type: "string" },
      "payload-config": { type: "string" },
      taxonomies: { type: "string" },
      url: { type: "string" },
      token: { type: "string" },
    },
  });
  const log = (line: string) => console.log(line);
  const downloadOptions = {
    allowPrivate: values["allow-private-assets"],
    maxBytes: MAX_ASSET_BYTES,
  };
  const [path] = positionals;

  let bundle: Bundle;
  if (values.from) {
    if (!isImportSource(values.from) || values.from === "json") {
      console.error(
        `Unknown source "${values.from}". Sources: ${Object.keys(IMPORT_SOURCES)
          .filter((source) => source !== "json")
          .join(", ")}.`,
      );
      return 1;
    }
    const result = await convert(values.from, path, values);
    bundle = result.bundle;
    log(
      `Converted the ${values.from} export: ${bundle.schema.models.length} models, ${bundle.entries.length} entries, ${bundle.assets.length} assets.`,
    );
    for (const warning of result.warnings) log(`  ! ${warning}`);
    if (values.out) {
      await embedAssetFiles(bundle, downloadOptions, log);
      await writeBundlePath(values.out, bundle);
      log(`Wrote the bundle to ${values.out}.`);
      return 0;
    }
  } else {
    if (!path) {
      console.error(`Give the bundle to import.\n\n${TRANSFER_USAGE}`);
      return 1;
    }
    bundle = await readBundlePath(path);
  }

  const remote = remoteOf(values);
  const [live, target] = await Promise.all([fetchSchema(remote), fetchExportHeader(remote)]);
  const where = `${live.project ?? "project"}/${live.environment}`;
  if (
    (values.project && values.project !== live.project) ||
    (values.env && values.env !== live.environment)
  ) {
    console.error(
      `The token is for ${where}, not ${values.project ?? live.project}/${values.env ?? live.environment}.`,
    );
    return 1;
  }
  const merge = mergeSchemas(live.snapshot, bundle.schema);
  if (merge.conflicts.length > 0) {
    console.error(`The bundle's schema doesn't fit ${where}:`);
    for (const conflict of merge.conflicts) console.error(`  ${conflict}`);
    return 1;
  }

  const localeMap: Record<string, string> = {};
  for (const pair of values.locale) {
    const [from, to] = pair.split("=");
    if (!from || !to) {
      console.error(`--locale takes <from>=<to>, like en-US=en; got "${pair}"`);
      return 1;
    }
    localeMap[from] = to;
  }
  const targetLocales = new Set(target.settings.locales.map((locale) => locale.code));
  const missingLocales = bundle.environment.locales
    .map((locale) => locale.code)
    .filter((code) => !targetLocales.has(localeMap[code] ?? code));
  const targetStages = new Set(target.settings.stages.map((stage) => stage.apiId));
  const missingStages = [
    ...new Set(bundle.entries.flatMap((entry) => Object.keys(entry.documents))),
  ].filter((stage) => !targetStages.has(stage));

  log(
    `Import of ${bundle.manifest.source.kind} bundle "${bundle.manifest.source.id}" into ${where}:`,
  );
  if (merge.ops.length === 0) log("  The schema already has every model and field.");
  else {
    log(`  Schema changes (schema version ${live.schemaVersion}):`);
    for (const op of merge.ops) log(`    ${describeOp(op, live.snapshot, merge.desired)}`);
  }
  const byModel = new Map<string, number>();
  for (const entry of bundle.entries) byModel.set(entry.model, (byModel.get(entry.model) ?? 0) + 1);
  log(
    `  Entries: ${[...byModel].map(([model, count]) => `${count} ${model}`).join(", ") || "none"}`,
  );
  log(
    `  Published: ${bundle.entries.filter((entry) => Object.keys(entry.documents).some((stage) => stage !== "DRAFT")).length}`,
  );
  log(`  Assets: ${bundle.assets.length}`);
  if (bundle.terms?.length) log(`  Taxonomy terms: ${bundle.terms.length}`);
  if (missingLocales.length > 0) {
    log(
      `  ! ${where} has no locale ${missingLocales.join(", ")}: content in it is left out. Add the locale under Settings → Locales, or map it with --locale ${missingLocales[0]}=${target.settings.defaultLocale}.`,
    );
  }
  if (missingStages.length > 0)
    log(`  ! ${where} has no stage ${missingStages.join(", ")}: content in it is left out.`);

  if (values["dry-run"]) {
    const problems = checkEntries(bundle, merge.desired);
    if (problems.length === 0) log("Every entry is valid. Nothing was changed (dry run).");
    else {
      log(`${problems.length} problem(s) the import would run into:`);
      for (const problem of problems.slice(0, 20)) log(`  ${problem}`);
      if (problems.length > 20) log(`  … and ${problems.length - 20} more`);
      log("Nothing was changed (dry run).");
    }
    return 0;
  }

  if (!values.yes) {
    if (!process.stdin.isTTY) {
      console.error("Refusing to import without --yes.");
      return 1;
    }
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question(`Type "${live.environment}" to import: `);
    prompt.close();
    if (answer.trim() !== live.environment) {
      console.error("Not imported.");
      return 1;
    }
  }

  if (merge.ops.length > 0) {
    const applied = await applyPlan(remote, {
      baseSchemaVersion: live.schemaVersion,
      ops: merge.ops,
      title: `Import from ${bundle.manifest.source.kind}: ${merge.ops.length} change(s)`,
      confirmDestructive: false,
    });
    log(`Applied the schema changes (schema version ${applied.schemaVersion}).`);
  }

  const source = bundle.manifest.source.id;
  const known = new Map<string, string>();
  for (let index = 0; index < bundle.assets.length; index += 100) {
    const found = await lookupAssets(
      remote,
      source,
      bundle.assets.slice(index, index + 100).map((asset) => ({ id: asset.id })),
    );
    for (const [id, assetId] of Object.entries(found)) known.set(id, assetId);
  }
  const downloads = assetDownloads(downloadOptions);
  let uploaded = 0;
  let failedAssets = 0;
  for (const asset of bundle.assets) {
    if (known.has(asset.id)) continue;
    const bytes =
      (asset.file ? bundle.files[asset.file] : undefined) ??
      (asset.url ? await downloads.fetch(asset, asset.url) : null);
    if (!bytes) {
      failedAssets++;
      continue;
    }
    const same = await lookupAssets(remote, source, [
      { id: asset.id, sha256: await sha256Base64(bytes) },
    ]);
    if (!same[asset.id]) {
      await uploadAsset(remote, source, asset, bytes);
      uploaded++;
    }
  }
  log(
    `Assets: ${uploaded} uploaded, ${bundle.assets.length - uploaded - failedAssets} already there${failedAssets ? `, ${failedAssets} without a file` : ""}.`,
  );
  downloads.report(log);

  // Segments before entries, whose variants target them (bundle version 3).
  const segments = bundle.environment.segments ?? [];
  if (segments.length > 0 || bundle.environment.maxVariantsPerEntry !== undefined) {
    const counts = await importSegments(remote, {
      segments,
      ...(bundle.environment.maxVariantsPerEntry !== undefined
        ? { maxVariantsPerEntry: bundle.environment.maxVariantsPerEntry }
        : {}),
    });
    log(`Segments: ${counts.created} created, ${counts.matched} already there.`);
  }

  // Taxonomy terms before entries, parents first, so entries' tags point at them.
  const terms = orderTerms(bundle.terms ?? []);
  if (terms.length > 0) {
    const counts = { created: 0, matched: 0, skipped: 0, failed: 0 };
    const failedTerms: string[] = [];
    for (let index = 0; index < terms.length; index += 200) {
      for (const result of await importTerms(remote, source, terms.slice(index, index + 200))) {
        counts[result.status]++;
        if (result.status === "failed") failedTerms.push(`${result.id}: ${result.error}`);
      }
    }
    log(
      `Taxonomy terms: ${counts.created} created, ${counts.matched} matched by apiId, ${counts.skipped} already there, ${counts.failed} failed.`,
    );
    for (const failure of failedTerms.slice(0, 20)) log(`  ${failure}`);
  }

  const size = Math.min(Math.max(Number(values.batch) || 25, 1), 50);
  const failures: ImportEntryResult[] = [];
  for (const pass of ["create", "link"] as const) {
    const counts = { created: 0, linked: 0, skipped: 0, failed: 0 };
    // Entries that couldn't be created have nothing to link.
    const failed = new Set(failures.map((failure) => failure.id));
    const entries = bundle.entries.filter((entry) => !failed.has(entry.id));
    let done = 0;
    for (const batch of batches(entries, pass === "link" ? Math.ceil(size / 2) : size)) {
      const results = await importEntries(remote, {
        source,
        pass,
        entries: batch,
        locales: localeMap,
      });
      for (const result of results) {
        counts[result.status]++;
        if (result.status === "failed") failures.push(result);
      }
      done += batch.length;
      process.stdout.write(
        `\r  ${pass === "create" ? "Creating" : "Linking and publishing"}: ${done}/${entries.length}`,
      );
    }
    process.stdout.write("\n");
    log(
      pass === "create"
        ? `Entries: ${counts.created} created, ${counts.skipped} already there, ${counts.failed} failed.`
        : `Links and publishing: ${counts.linked} done, ${counts.skipped} with nothing to do, ${counts.failed} failed.`,
    );
  }
  if (failures.length > 0) {
    log("Failed:");
    for (const failure of failures.slice(0, 20)) log(`  ${failure.id}: ${failure.error}`);
    if (failures.length > 20) log(`  … and ${failures.length - 20} more`);
    log("Fix them and run the same import again: what was imported is skipped.");
    return 1;
  }
  log(`Imported into ${where}.`);
  return 0;
}
