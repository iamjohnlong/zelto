import { type ModelDef, parseCsv } from "@zelto/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addRoleMember,
  changeSchema,
  field,
  newBackend,
  setupProject,
  signUp,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

/**
 * Translation files and connectors (L10N-08, docs/TRANSLATION-FILES.md): XLIFF and CSV export
 * and import with rich text and components, outdated sources, the translation memory, and the
 * DeepL connector with a mocked API.
 */

const hero: ModelDef = {
  id: "mdl_hero",
  apiId: "Hero",
  pluralApiId: "Heroes",
  displayName: "Hero",
  kind: "component",
  fields: [
    field({ id: "fld_h_heading", apiId: "heading", type: "string", localized: true }),
    field({ id: "fld_h_note", apiId: "note", type: "string" }),
  ],
};
const page: ModelDef = {
  id: "mdl_page",
  apiId: "Page",
  pluralApiId: "Pages",
  displayName: "Page",
  kind: "model",
  titleFieldId: "fld_title",
  fields: [
    field({ id: "fld_title", apiId: "title", type: "string", localized: true }),
    field({ id: "fld_body", apiId: "body", type: "richText", localized: true }),
    field({ id: "fld_code", apiId: "code", type: "string" }),
    field({
      id: "fld_blocks",
      apiId: "blocks",
      type: "component",
      list: true,
      config: { allowedComponentIds: ["mdl_hero"] },
    }),
    field({
      id: "fld_local",
      apiId: "local",
      type: "component",
      list: true,
      localized: true,
      config: { allowedComponentIds: ["mdl_hero"] },
    }),
  ],
};

const link = { type: "link", attrs: { href: "https://example.com" } };
const body = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Read " },
        { type: "text", text: "the docs", marks: [{ type: "bold" }, link] },
        { type: "hardBreak" },
        { type: "text", text: "today" },
      ],
    },
  ],
};

/** English → German, word for word: what the scripted "vendor" does to text. */
const WORDS: Record<string, string> = {
  Welcome: "Willkommen",
  Read: "Lies",
  "the docs": "die Doku",
  today: "heute",
  "Big news": "Große Neuigkeiten",
  Local: "Lokal",
};
const german = (text: string) =>
  Object.entries(WORDS).reduce((result, [en, de]) => result.split(en).join(de), text);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup() {
  const t = newBackend();
  const { owner, projectId, environmentId } = await setupProject(t);
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: hero },
    { op: "createModel", model: page },
  ]);
  await owner.mutation(api.environments.updateLocales, {
    environmentId,
    defaultLocale: "en",
    locales: [
      { code: "en", displayName: "English", fallbacks: [] },
      { code: "de", displayName: "German", fallbacks: ["en"] },
    ],
  });
  const entryId: Id<"entries"> = await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Page",
    data: {
      title: "Welcome",
      body,
      code: "X1",
      blocks: [{ id: "cmp_one", component: "Hero", data: { heading: "Big news", note: "n" } }],
      local: [{ id: "cmp_loc", component: "Hero", data: { heading: "Local", note: "Local note" } }],
    },
  });
  const exportFile = (format: "xliff2" | "xliff12" | "csv", extra: { useMemory?: boolean } = {}) =>
    owner.mutation(api.translations.exportFile, {
      environmentId,
      selection: { kind: "entries", entryIds: [entryId] },
      sourceLocale: "en",
      targetLocale: "de",
      format,
      ...extra,
    });
  const german = () =>
    owner.query(api.entries.get, { entryId, stage: "DRAFT", locale: "de" }).then((view) => {
      if (!view) throw new Error("no draft");
      return view.data;
    });
  return { t, owner, projectId, environmentId, entryId, exportFile, german };
}

/** A vendor's work on an XLIFF file: a target after each source, its text translated. */
function translateXliff(xml: string): string {
  return xml.replace(
    /<source( xml:space="preserve")?>([\s\S]*?)<\/source>/g,
    (whole, space: string | undefined, inner: string) =>
      `${whole}<target${space ?? ""}>${inner
        .replace(/>([^<]*)</g, (_, text: string) => `>${german(text)}<`)
        .replace(/^[^<]+/, german)
        .replace(/[^>]+$/, german)}</target>`,
  );
}

describe("XLIFF", () => {
  it.each(["xliff2", "xliff12"] as const)(
    "%s: round-trips rich text and components, and marks outdated sources",
    { timeout: 30_000 },
    async (format) => {
      const { owner, environmentId, entryId, exportFile, german: de } = await setup();
      const exported = await exportFile(format);
      // Title, body, the shared block's heading, and the localized block's heading and note.
      expect(exported).toMatchObject({ entries: 1, units: 5, segments: 5, prefilled: 0 });
      expect(exported.content).toContain(format === "xliff2" ? "<pc " : "<g ");
      expect(exported.content).toContain("fld_blocks.cmp_one.fld_h_heading");
      expect(exported.content).not.toContain("X1");

      // The source title changes after the export: its translation is outdated.
      await owner.mutation(api.entries.update, {
        entryId,
        locale: "en",
        data: { title: "Welcome home" },
      });
      const content = translateXliff(exported.content);
      const preview = await owner.query(api.translations.previewImport, { environmentId, content });
      expect(preview.counts).toMatchObject({ ready: 4, outdated: 1, invalid: 0 });
      const outdated = preview.units.find((unit) => unit.status === "outdated");
      expect(outdated).toMatchObject({ unitId: "fld_title", before: null, after: "Willkommen" });
      expect(preview.units.find((unit) => unit.unitId === "fld_body")).toMatchObject({
        source: "Read the docs\ntoday",
        after: "Lies die Doku\nheute",
      });

      const result = await owner.mutation(api.translations.applyImport, { environmentId, content });
      expect(result).toMatchObject({ written: 4, entries: 1 });
      const data = await de();
      // The outdated title isn't written: German still falls back to English.
      expect(data.title).toBe("Welcome home");
      expect(data.body).toEqual({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Lies " },
              { type: "text", text: "die Doku", marks: [{ type: "bold" }, link] },
              { type: "hardBreak" },
              { type: "text", text: "heute" },
            ],
          },
        ],
      });
      // The shared block keeps its structure; the localized one becomes German's own.
      expect(data.blocks).toEqual([
        { id: "cmp_one", component: "Hero", data: { heading: "Große Neuigkeiten", note: "n" } },
      ]);
      expect(data.local).toEqual([
        { id: "cmp_loc", component: "Hero", data: { heading: "Lokal", note: "Lokal note" } },
      ]);

      // With applyOutdated, the outdated translation is written too.
      const again = await owner.mutation(api.translations.applyImport, {
        environmentId,
        content,
        applyOutdated: true,
      });
      expect(again.counts).toMatchObject({ unchanged: 4, outdated: 1 });
      expect((await de()).title).toBe("Willkommen");
    },
  );

  it("refuses translations that break inline codes", { timeout: 30_000 }, async () => {
    const { owner, environmentId, exportFile } = await setup();
    const { content } = await exportFile("xliff2");
    const broken = translateXliff(content).replace(
      /(<target xml:space="preserve">(?:(?!<\/target>)[\s\S])*?)<ph [^>]*\/>/,
      "$1",
    );
    const preview = await owner.query(api.translations.previewImport, {
      environmentId,
      content: broken,
    });
    expect(preview.units.find((unit) => unit.unitId === "fld_body")).toMatchObject({
      status: "invalid",
      problem: expect.stringContaining("line break"),
    });
  });
});

describe("CSV", () => {
  it("round-trips through a spreadsheet", { timeout: 30_000 }, async () => {
    const { owner, environmentId, exportFile, german: de } = await setup();
    const exported = await exportFile("csv");
    const [header = [], ...rows] = parseCsv(exported.content.replace(/^\uFEFF/, ""));
    const source = header.indexOf("source (en)");
    const target = header.indexOf("target (de)");
    expect(rows).toHaveLength(5);
    const body = rows.find((row) => row[1] === "fld_body");
    expect(body?.[source]).toBe("Read {1}{2}the docs{/2}{/1}{3/}today");
    const cell = (value: string) =>
      /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
    const filled = [
      header,
      ...rows.map((row) =>
        row.map((value, index) => (index === target ? german(row[source] ?? "") : value)),
      ),
    ]
      .map((row) => row.map(cell).join(","))
      .join("\n");
    const result = await owner.mutation(api.translations.applyImport, {
      environmentId,
      content: filled,
    });
    expect(result).toMatchObject({ written: 5 });
    const data = await de();
    expect(data.title).toBe("Willkommen");
    expect(data.body).toMatchObject({
      content: [
        {
          content: [
            { text: "Lies " },
            { text: "die Doku", marks: [{ type: "bold" }, link] },
            { type: "hardBreak" },
            { text: "heute" },
          ],
        },
      ],
    });
  });
});

describe("translation memory", () => {
  it("pre-fills exact matches in exports and translate-from-locale", {
    timeout: 30_000,
  }, async () => {
    const { owner, environmentId, entryId, exportFile } = await setup();
    const exported = await exportFile("xliff2");
    await owner.mutation(api.translations.applyImport, {
      environmentId,
      content: translateXliff(exported.content),
    });
    const stats = await owner.query(api.translations.memoryStats, { environmentId });
    expect(stats.pairs).toEqual([{ sourceLocale: "en", targetLocale: "de", count: 5 }]);

    // A second entry sharing the title: its export starts translated.
    const otherId: Id<"entries"> = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Page",
      data: { title: "Welcome", body },
    });
    const next = await owner.mutation(api.translations.exportFile, {
      environmentId,
      selection: { kind: "model", modelApiId: "Page" },
      sourceLocale: "en",
      targetLocale: "de",
      format: "xliff2",
    });
    expect(next.entries).toBe(2);
    expect(next.prefilled).toBe(next.segments);
    expect(next.content).toContain('subState="tsr:memory"');
    expect(next.content).toContain('<target xml:space="preserve">Willkommen</target>');
    // Without the memory, nothing is pre-filled.
    expect((await exportFile("xliff2", { useMemory: false })).prefilled).toBe(0);

    // translate-from-locale takes remembered texts without asking any provider.
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("DEEPL_API_KEY", "key:fx");
    const suggestions = await owner.action(api.translate.fields, {
      entryId: otherId,
      sourceLocale: "en",
      targetLocale: "de",
      fieldApiIds: ["title", "body"],
      provider: { kind: "deepl" },
    });
    expect(suggestions.map((row) => [row.apiId, row.fromMemory])).toEqual([
      ["title", true],
      ["body", true],
    ]);
    expect(suggestions[0]?.suggestion).toBe("Willkommen");
    expect(fetch).not.toHaveBeenCalled();

    // Accepted translations are remembered too.
    await owner.mutation(api.translations.rememberApproved, {
      environmentId,
      sourceLocale: "en",
      targetLocale: "de",
      texts: [{ type: "string", source: "Contact us", target: "Kontakt" }],
    });
    const rows = await owner.query(api.translations.memory, {
      environmentId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(rows.page[0]).toMatchObject({
      source: "Contact us",
      target: "Kontakt",
      origin: "approved",
    });
    void entryId;
  });

  it("shows restricted roles only rows from content they may read", {
    timeout: 30_000,
  }, async () => {
    const { t, owner, environmentId, entryId, exportFile } = await setup();
    const exported = await exportFile("xliff2");
    await owner.mutation(api.translations.applyImport, {
      environmentId,
      content: translateXliff(exported.content),
    });
    const remember = (source: string, target: string, from?: { field: string }) =>
      owner.mutation(api.translations.rememberApproved, {
        environmentId,
        sourceLocale: "en",
        targetLocale: "de",
        texts: [{ type: "string", source, target, ...(from ? { field: from.field } : {}) }],
        ...(from ? { entryId } : {}),
      });
    // Without saying where it came from (as rows remembered before this was recorded).
    await remember("Contact us", "Kontakt");
    await remember("Thanks", "Danke", { field: "title" });

    const projectId = (await t.run(
      async (ctx) => (await ctx.db.get(environmentId))?.projectId,
    )) as Id<"projects">;
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "No bodies",
      permissions: ["content:read"],
      fieldAccess: [{ modelId: "mdl_page", fieldId: "fld_body", access: "hidden" }],
    });
    const reader = await signUp(t, "reader");
    await reader.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      await ctx.db.insert("projectMembers", { projectId, userId: reader.userId, roleId });
    });
    const sources = async (client: typeof owner) =>
      (
        await client.query(api.translations.memory, {
          environmentId,
          paginationOpts: { numItems: 50, cursor: null },
        })
      ).page.map((row) => row.source);

    const all = await sources(owner);
    const visible = await sources(reader);
    expect(all).toEqual(expect.arrayContaining(["Contact us", "Thanks", "Welcome", "Big news"]));
    expect(all.some((source) => source.includes("the docs"))).toBe(true);
    // The hidden body's segments and the row that doesn't say where it's from stay hidden.
    expect(visible).toEqual(expect.arrayContaining(["Thanks", "Welcome", "Big news"]));
    expect(visible).not.toContain("Contact us");
    expect(visible.some((source) => source.includes("the docs"))).toBe(false);
    const stats = await reader.query(api.translations.memoryStats, { environmentId });
    expect(stats.pairs).toEqual([
      { sourceLocale: "en", targetLocale: "de", count: visible.length },
    ]);
  });

  it("fills a limited role's files and translations only from content it may read", {
    timeout: 30_000,
  }, async () => {
    const { t, owner, projectId, environmentId, entryId, exportFile } = await setup();
    const exported = await exportFile("xliff2");
    await owner.mutation(api.translations.applyImport, {
      environmentId,
      content: translateXliff(exported.content),
    });
    vi.stubEnv("DEEPL_API_KEY", "key:fx");
    const limits = { permissions: ["content:read", "content:update"], fieldAccess: [] };
    const translated = async (name: string, locales: string[]) => {
      const client = await addRoleMember(t, owner, projectId, name, {
        ...limits,
        contentRules: [{ actions: ["read"], locales }],
      });
      const file = await client.mutation(api.translations.exportFile, {
        environmentId,
        selection: { kind: "model", modelApiId: "Page" },
        sourceLocale: "en",
        targetLocale: "de",
        format: "xliff2",
      });
      const asked: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          const { text } = JSON.parse(String(init.body)) as { text: string[] };
          asked.push(...text);
          return Response.json({ translations: text.map(() => ({ text: "maschinell" })) });
        }),
      );
      const [title] = await client.action(api.translate.fields, {
        entryId,
        sourceLocale: "en",
        targetLocale: "de",
        fieldApiIds: ["title"],
        provider: { kind: "deepl" },
      });
      return { prefilled: file.prefilled > 0, title: title?.suggestion, asked: asked.length };
    };
    // German was remembered from entries an English reader can't read in German.
    expect(await translated("english", ["en"])).toEqual({
      prefilled: false,
      title: "maschinell",
      asked: 1,
    });
    expect(await translated("bilingual", ["en", "de"])).toEqual({
      prefilled: true,
      title: "Willkommen",
      asked: 0,
    });
  });
});

describe("machine translation connectors", () => {
  it("translates with DeepL, keeping formatting and protected terms", {
    timeout: 30_000,
  }, async () => {
    const { owner, environmentId, entryId } = await setup();
    await owner.mutation(api.localization.saveGlossary, {
      environmentId,
      glossary: { terms: [], doNotTranslate: ["docs"] },
    });
    vi.stubEnv("DEEPL_API_KEY", "secret:fx");
    const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        requests.push({ url, headers: new Headers(init.headers), body });
        const texts: string[] = body.text;
        return new Response(
          JSON.stringify({
            translations: texts.map((text) => ({
              detected_source_language: "EN",
              text: text.replace("Read", "Lies").replace("the ", "die ").replace("today", "heute"),
            })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );
    const suggestions = await owner.action(api.translate.fields, {
      entryId,
      sourceLocale: "en",
      targetLocale: "de",
      fieldApiIds: ["body", "blocks"],
      provider: { kind: "deepl" },
    });
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.url).toBe("https://api-free.deepl.com/v2/translate");
    expect(request?.headers.get("Authorization")).toBe("DeepL-Auth-Key secret:fx");
    expect(request?.body).toMatchObject({
      source_lang: "EN",
      target_lang: "DE",
      tag_handling: "xml",
      text: [
        'Read <pc id="1"><pc id="2">the <keep>docs</keep></pc></pc><ph id="3"></ph>today',
        "Big news",
      ],
    });
    const [bodySuggestion, blocks] = suggestions;
    expect(bodySuggestion?.suggestion).toMatchObject({
      content: [
        {
          content: [
            { text: "Lies " },
            { text: "die docs", marks: [{ type: "bold" }, link] },
            { type: "hardBreak" },
            { text: "heute" },
          ],
        },
      ],
    });
    expect(blocks?.parts?.[0]).toMatchObject({ itemId: "cmp_one", suggestion: "Big news" });

    // A refused key is the connector's failure, said plainly.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 403 })),
    );
    const refused = owner.action(api.translate.fields, {
      entryId,
      sourceLocale: "en",
      targetLocale: "de",
      fieldApiIds: ["title"],
      provider: { kind: "deepl" },
    });
    await expect(refused).rejects.toThrow(/API key was refused/);
  });
});
