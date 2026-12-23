import { type ModelDef, type SchemaSnapshot, splitLocalized } from "@zelto/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  changeSchema,
  errorCode,
  field,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { resolveHost } from "./lib/outboundNet";
import { entryRows, jsonLinesFiles, MAX_FILE_BYTES } from "./lib/warehouse";

/** The bucket: what each PUT wrote, by object key. */
let objects: Map<string, string>;
let failWith: number | undefined;
/** The bodies' sizes, by object key. */
let sizes: Map<string, number>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("ZELTO_ENCRYPTION_KEY", "k".repeat(40));
  objects = new Map();
  sizes = new Map();
  failWith = undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      expect(headers.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
      );
      if (failWith) {
        return new Response("<Error><Code>AccessDenied</Code><Message>No</Message></Error>", {
          status: failWith,
        });
      }
      const key = decodeURIComponent(new URL(url).pathname.replace(/^\/exports\//, ""));
      const body = init.body as ArrayBuffer;
      objects.set(key, new TextDecoder().decode(body));
      sizes.set(key, body.byteLength);
      return new Response(null, { status: 200 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const lines = (text: string | undefined) =>
  (text ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

async function setup() {
  const t = newBackend();
  const project = await setupProject(t);
  const { owner, projectId, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  const hello = await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: { title: "Hello", slug: "hello", rating: 5 },
  });
  await owner.mutation(api.entries.publish, { entryId: hello });
  await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: { title: "Draft only", slug: "draft-only" },
  });
  await owner.mutation(api.warehouseExports.save, {
    projectId,
    enabled: true,
    endpoint: "https://s3.example.com",
    region: "auto",
    bucket: "exports",
    prefix: "/zelto/",
    pathStyle: true,
    accessKeyId: "AKIDTEST",
    secretAccessKey: "secret-key-for-tests",
    intervalMinutes: 60,
    environmentIds: [environmentId],
    stages: ["PUBLISHED"],
  });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return { t, ...project, hello };
}

describe("warehouse export", () => {
  it("writes a snapshot of flattened rows by apiId, then the changes from the change feed", async () => {
    const { t, owner, projectId, hello } = await setup();
    expect(
      await owner.mutation(api.warehouseExports.runNow, { projectId, kind: "incremental" }),
    ).toBe(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const keys = [...objects.keys()];
    const folder = keys.find((key) => key.endsWith("/schema.json"))?.replace(/\/schema\.json$/, "");
    expect(folder).toMatch(/^zelto\/demo\/main\/snapshots\/\d{4}-\d{2}-\d{2}T[\d-]+Z$/);
    const schema = JSON.parse(objects.get(`${folder}/schema.json`) ?? "{}");
    expect(schema.tables.map((table: { name: string }) => table.name)).toEqual(["Post", "Asset"]);

    // Only the published entry, in PUBLISHED, one row per locale, by apiId.
    const postFile = keys.find((key) => key.startsWith(`${folder}/Post/part-`));
    const rows = lines(objects.get(postFile ?? ""));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: hello,
      _model: "Post",
      _stage: "PUBLISHED",
      _locale: "en",
      title: "Hello",
      slug: "hello",
      rating: 5,
    });
    expect(rows[0]?._publishedAt).toEqual(expect.any(String));
    expect(Object.keys(rows[0] ?? {})).not.toContain("fld_title");

    const manifest = JSON.parse(objects.get(`${folder}/manifest.json`) ?? "{}");
    expect(manifest).toMatchObject({ project: "demo", environment: "main", rows: 1 });
    expect(JSON.parse(objects.get("zelto/demo/main/latest.json") ?? "{}").snapshot).toBe(folder);

    // Changes since the snapshot: an edit published, then an unpublish.
    await owner.mutation(api.entries.update, {
      entryId: hello,
      locale: "en",
      data: { title: "Hello again" },
    });
    await owner.mutation(api.entries.publish, { entryId: hello });
    objects.clear();
    await owner.mutation(api.warehouseExports.runNow, { projectId, kind: "incremental" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const [changeKey] = [...objects.keys()];
    expect(changeKey).toMatch(
      /^zelto\/demo\/main\/changes\/\d{4}-\d{2}-\d{2}\/\d{12}-\d{12}\.jsonl$/,
    );
    const changes = lines(objects.get(changeKey ?? ""));
    expect(changes).toEqual([
      expect.objectContaining({
        _op: "upsert",
        _id: hello,
        _stage: "PUBLISHED",
        _locale: "en",
        title: "Hello again",
        _sequence: expect.any(Number),
      }),
    ]);

    await owner.mutation(api.entries.unpublish, { entryId: hello });
    objects.clear();
    await owner.mutation(api.warehouseExports.runNow, { projectId, kind: "incremental" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(lines([...objects.values()][0])).toEqual([
      expect.objectContaining({ _op: "delete", _id: hello, _model: "Post", _stage: "PUBLISHED" }),
    ]);

    // Nothing new: no file.
    objects.clear();
    await owner.mutation(api.warehouseExports.runNow, { projectId, kind: "incremental" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(objects.size).toBe(0);
    const status = await owner.query(api.warehouseExports.get, { projectId });
    expect(status?.settings).toMatchObject({ prefix: "zelto", hasSecret: true });
    expect(status?.settings).not.toHaveProperty("secretAccessKey");
    expect(status?.runs.map((run) => [run.kind, run.status])).toEqual([
      ["incremental", "done"],
      ["incremental", "done"],
      ["incremental", "done"],
      ["snapshot", "done"],
    ]);
  });

  it("seals the secret and records a failed run with the storage's error", async () => {
    const { t, owner, projectId } = await setup();
    const stored = await t.run(async (ctx) => await ctx.db.query("warehouseExports").first());
    expect(stored?.secretAccessKey).toMatch(/^v1\./);
    expect(stored?.secretAccessKey).not.toContain("secret-key-for-tests");

    failWith = 403;
    await owner.mutation(api.warehouseExports.runNow, { projectId, kind: "snapshot" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const status = await owner.query(api.warehouseExports.get, { projectId });
    expect(status?.runs[0]).toMatchObject({
      status: "failed",
      error: "Storage answered 403 AccessDenied: No",
    });
    expect(status?.states[0]?.cursor).toBeNull();
    const health = await owner.query(api.health.details, { projectId });
    expect(health.checks.find((check) => check.id === "exports")?.status).toBe("error");
  });

  it("splits rows over several files when they pass the size of one", async () => {
    const { t, owner, projectId, environmentId } = await setup();
    const body = "x".repeat(800_000);
    const ids: string[] = [];
    const publish = async (count: number) => {
      for (let index = 0; index < count; index++) {
        const slug = `big-${ids.length}`;
        const entryId = await owner.mutation(api.entries.create, {
          environmentId,
          modelApiId: "Post",
          data: { title: slug, slug, body },
        });
        await owner.mutation(api.entries.publish, { entryId });
        ids.push(entryId);
      }
    };
    const run = async (kind: "snapshot" | "incremental") => {
      objects.clear();
      sizes.clear();
      await owner.mutation(api.warehouseExports.runNow, { projectId, kind });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(Math.max(...sizes.values())).toBeLessThanOrEqual(MAX_FILE_BYTES);
    };
    const rowsOf = (keys: string[]) => keys.flatMap((key) => lines(objects.get(key)));

    await publish(5);
    await run("snapshot");
    const parts = [...objects.keys()].filter((key) => key.includes("/Post/part-"));
    expect(parts.map((key) => key.split("/").at(-1))).toEqual([
      "part-00001.jsonl",
      "part-00002.jsonl",
    ]);
    const exported = rowsOf(parts);
    expect(exported.map((row) => row._id)).toEqual(expect.arrayContaining(ids));
    expect(exported).toHaveLength(6);
    expect(exported.filter((row) => row.body === body)).toHaveLength(5);
    const manifest = [...objects].find(([key]) => key.endsWith("/manifest.json"))?.[1] ?? "{}";
    // The schema and the two parts.
    expect(JSON.parse(manifest)).toMatchObject({ rows: 6, files: 3 });

    await publish(5);
    await run("incremental");
    const changes = [...objects.keys()].map((key) => key.split("/").at(-1));
    expect(changes).toEqual([
      expect.stringMatching(/^\d{12}-\d{12}-part-00000\.jsonl$/),
      expect.stringMatching(/^\d{12}-\d{12}-part-00001\.jsonl$/),
    ]);
    expect(
      rowsOf([...objects.keys()])
        .map((row) => row._id)
        .sort(),
    ).toEqual(ids.slice(5).sort());
  });

  it("tests the connection through the same address check, without following redirects", async () => {
    const { owner, projectId } = await setup();
    const test = () => owner.action(api.warehouseExports.testConnection, { projectId });
    expect(await test()).toMatchObject({ ok: true });
    expect([...objects.keys()]).toEqual(["zelto/demo/_zelto/connection-test.json"]);

    const fetched = vi.fn(
      async () => new Response(null, { status: 307, headers: { Location: "https://a.example/" } }),
    );
    vi.stubGlobal("fetch", fetched);
    expect(await test()).toEqual({ ok: false, message: "Storage answered 307" });
    expect(fetched).toHaveBeenCalledTimes(1);

    const lookup = vi.mocked(resolveHost);
    const original = lookup.getMockImplementation();
    lookup.mockImplementation(async () => [{ address: "10.0.0.5", family: 4 }]);
    try {
      const refused = await test();
      expect(refused.ok).toBe(false);
      expect(refused.message).toContain("doesn't lead to a public address");
      expect(fetched).toHaveBeenCalledTimes(1);
    } finally {
      if (original) lookup.mockImplementation(original);
    }
  });

  it("keeps the secret key on the same endpoint, and asks for it again on another", async () => {
    const { owner, projectId, environmentId } = await setup();
    const save = (patch: { endpoint: string; secretAccessKey?: string }) =>
      owner.mutation(api.warehouseExports.save, {
        projectId,
        enabled: true,
        region: "auto",
        bucket: "exports",
        prefix: "",
        pathStyle: true,
        accessKeyId: "AKIDTEST",
        intervalMinutes: 60,
        environmentIds: [environmentId],
        stages: ["PUBLISHED"],
        ...patch,
      });
    await save({ endpoint: "https://s3.example.com/storage" });
    await expect(save({ endpoint: "https://s3.other.example" })).rejects.toMatchObject({
      data: { code: "VALIDATION_FAILED", details: { field: "secretAccessKey" } },
    });
    await save({ endpoint: "https://s3.other.example", secretAccessKey: "another" });
  });

  it("re-checks the endpoint's address before sending, unless private targets are allowed", async () => {
    const { t, owner, projectId } = await setup();
    // The saved name now resolves to a private address.
    const lookup = vi.mocked(resolveHost);
    const original = lookup.getMockImplementation();
    lookup.mockImplementation(async () => [{ address: "10.0.0.5", family: 4 }]);
    try {
      await owner.mutation(api.warehouseExports.runNow, { projectId, kind: "snapshot" });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(objects.size).toBe(0);
      const refused = await owner.query(api.warehouseExports.get, { projectId });
      expect(refused?.runs[0]).toMatchObject({ status: "failed" });
      expect(refused?.runs[0]?.error).toContain("doesn't lead to a public address");

      vi.stubEnv("ZELTO_REMOTE_ALLOW_PRIVATE", "1");
      await owner.mutation(api.warehouseExports.runNow, { projectId, kind: "snapshot" });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(objects.size).toBeGreaterThan(0);
    } finally {
      if (original) lookup.mockImplementation(original);
    }
  });

  it("validates the settings and takes settings:write", async () => {
    const { t, owner, projectId, environmentId } = await setup();
    const base = {
      projectId,
      enabled: true,
      endpoint: "https://s3.example.com",
      region: "auto",
      bucket: "exports",
      prefix: "",
      pathStyle: true,
      accessKeyId: "AKIDTEST",
      intervalMinutes: 60,
      environmentIds: [environmentId],
      stages: ["PUBLISHED"],
    };
    expect(
      await errorCode(owner.mutation(api.warehouseExports.save, { ...base, bucket: "No_Caps" })),
    ).toBe("VALIDATION_FAILED");
    expect(
      await errorCode(
        owner.mutation(api.warehouseExports.save, { ...base, endpoint: "http://127.0.0.1:9000" }),
      ),
    ).toBe("VALIDATION_FAILED");
    expect(
      await errorCode(owner.mutation(api.warehouseExports.save, { ...base, stages: ["QA"] })),
    ).toBe("VALIDATION_FAILED");
    expect(
      await errorCode(
        owner.mutation(api.warehouseExports.save, { ...base, prefix: "zelto/../other-bucket" }),
      ),
    ).toBe("VALIDATION_FAILED");
    const editor = await addMember(t, projectId, "editor", "editor");
    expect(await errorCode(editor.mutation(api.warehouseExports.save, base))).toBe("FORBIDDEN");
    expect(
      await errorCode(
        editor.mutation(api.warehouseExports.runNow, { projectId, kind: "snapshot" }),
      ),
    ).toBe("FORBIDDEN");
  });
});

describe("warehouse rows", () => {
  it("fill files up to the size cap and are never split", () => {
    const rows = ["a", "b", "c"].map((id) => ({ _id: id, _model: "Post", _stage: "DRAFT" }));
    const line = `${JSON.stringify(rows[0])}\n`.length;
    const texts = (maxBytes: number) =>
      jsonLinesFiles(rows, maxBytes).map((file) => lines(new TextDecoder().decode(file)));
    expect(texts(line * 3)).toEqual([rows]);
    expect(texts(line * 3 - 1)).toEqual([rows.slice(0, 2), rows.slice(2)]);
    expect(jsonLinesFiles([])).toEqual([]);
    expect(() => texts(line - 1)).toThrow(/^a \(Post, DRAFT\) is too large to export/);
    // Bytes count, not characters.
    expect(() => jsonLinesFiles([{ _id: "ü".repeat(10) }], 25)).toThrow(/too large/);
  });

  it("give each locale its own view of shared blocks, with item ids", () => {
    const quote: ModelDef = {
      id: "mdl_quote",
      apiId: "Quote",
      pluralApiId: "Quotes",
      displayName: "Quote",
      kind: "component",
      fields: [
        field({ id: "fld_text", apiId: "text", type: "text", localized: true }),
        field({ id: "fld_author", apiId: "author", type: "string" }),
      ],
    };
    const page: ModelDef = {
      id: "mdl_page",
      apiId: "Page",
      pluralApiId: "Pages",
      displayName: "Page",
      kind: "model",
      fields: [
        field({ id: "fld_title", apiId: "title", type: "string", localized: true }),
        field({
          id: "fld_blocks",
          apiId: "blocks",
          type: "component",
          list: true,
          config: { allowedComponentIds: ["mdl_quote"] },
        }),
      ],
    };
    const snapshot: SchemaSnapshot = { models: [quote, page], enumerations: [] };
    const block = (data: Record<string, unknown>) => [
      { id: "cmp_one", component: "mdl_quote", data: { fld_author: "Ada", ...data } },
    ];
    // The documents writing English, then German without its own text, would store.
    const en = splitLocalized(page, snapshot, {
      fld_title: "Home",
      fld_blocks: block({ fld_text: "One" }),
    });
    const de = splitLocalized(page, snapshot, { fld_title: "Start", fld_blocks: block({}) });
    const rows = entryRows(
      page,
      snapshot,
      { _id: "e1" as Id<"entries">, _creationTime: 0 },
      "PUBLISHED",
      [
        { locale: "*", data: en.neutral, updatedAt: 1 },
        { locale: "en", data: en.localized, updatedAt: 1 },
        { locale: "de", data: de.localized, updatedAt: 2 },
      ],
    );
    expect(rows.map((row) => [row._locale, row.title, row.blocks])).toEqual([
      ["en", "Home", [{ id: "cmp_one", component: "Quote", data: { text: "One", author: "Ada" } }]],
      ["de", "Start", [{ id: "cmp_one", component: "Quote", data: { author: "Ada" } }]],
    ]);
  });
});
