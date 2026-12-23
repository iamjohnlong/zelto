import { applyOps, type ModelDef, type SchemaSnapshot } from "@zelto/core";
import { describe, expect, it } from "vitest";
import {
  type Bundle,
  type BundleEntry,
  BundleError,
  type BundleTerm,
  bundleFiles,
  finalizeAssetFiles,
  readBundle,
  sha256Hex,
} from "./bundle";
import { importContentful } from "./contentful";
import { inferSchemaFromJson, inferSchemaFromJsonLd } from "./infer";
import { collectLinks, mapLinks } from "./links";
import { bundleLocaleView, bundleStageDocuments, withBundleItemIds } from "./localizedDocuments";
import { mergeSchemas } from "./mergeSchema";
import { inspectHtml } from "./page";
import { schemaFromExport } from "./sources";
import { fixture } from "./testing";
import { unzipFiles, zipFiles } from "./zip";

const contentful = importContentful(JSON.parse(fixture("contentful-export.json"))).bundle;

describe("bundles", () => {
  it("survive a zip round trip, asset files included", async () => {
    const bundle: Bundle = structuredClone(contentful);
    const bytes = new TextEncoder().encode("not really a jpeg");
    bundle.files["assets/upload/sunrise.jpg"] = bytes;
    const [asset] = bundle.assets;
    if (!asset) throw new Error("fixture has an asset");
    asset.file = "assets/upload/sunrise.jpg";
    await finalizeAssetFiles(bundle);
    const sha = await sha256Hex(bytes);
    expect(asset).toMatchObject({ file: `assets/${sha}`, sha256: sha, size: bytes.byteLength });

    const read = readBundle(unzipFiles(zipFiles(bundleFiles(bundle))));
    expect(read.schema).toEqual(bundle.schema);
    expect(read.entries).toEqual(bundle.entries);
    expect(read.assets).toEqual(bundle.assets);
    expect(read.files).toEqual({ [`assets/${sha}`]: bytes });
    expect(read.manifest).toMatchObject({
      format: "zelto-bundle",
      version: 5,
      counts: { models: 2, enumerations: 1, entries: 3, assets: 1 },
    });
  });

  it("are read from a zipped folder, and refused when from a newer format", () => {
    const files = bundleFiles(contentful);
    const nested = Object.fromEntries(
      Object.entries(files).map(([path, file]) => [`export/${path}`, file]),
    );
    expect(readBundle(unzipFiles(zipFiles(nested))).entries).toHaveLength(3);
    const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
    const newer = {
      ...files,
      "manifest.json": new TextEncoder().encode(JSON.stringify({ ...manifest, version: 6 })),
    };
    expect(() => readBundle(newer)).toThrow(BundleError);
    expect(() => readBundle({ ...files, "schema.json": new TextEncoder().encode("{}") })).toThrow(
      "schema.json isn't a Zelto schema snapshot",
    );
  });

  it("carry taxonomy terms parents first and entries' place in a hierarchy; v1 reads without", () => {
    const terms: BundleTerm[] = [
      { id: "t_web", taxonomy: "Topics", apiId: "web", name: "Web", parent: "t_tech", position: 0 },
      { id: "t_life", taxonomy: "Topics", apiId: "life", name: "Life", parent: null, position: 1 },
      { id: "t_tech", taxonomy: "Topics", apiId: "tech", name: "Tech", parent: null, position: 0 },
    ];
    const [first, ...rest] = contentful.entries;
    if (!first) throw new Error("fixture has entries");
    const bundle: Bundle = {
      ...structuredClone(contentful),
      entries: [{ ...first, parent: "p1", position: 2 }, ...rest],
      terms,
    };
    const files = bundleFiles(bundle);
    const read = readBundle(files);
    expect(read.terms?.map((term) => term.id)).toEqual(["t_tech", "t_web", "t_life"]);
    expect(read.entries[0]).toMatchObject({ parent: "p1", position: 2 });
    expect(read.manifest.counts.terms).toBe(3);

    const { "terms.jsonl": _terms, ...v1 } = files;
    const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
    const old = readBundle({
      ...v1,
      "manifest.json": new TextEncoder().encode(JSON.stringify({ ...manifest, version: 1 })),
    });
    expect(old.terms).toEqual([]);
    expect(() =>
      readBundle({ ...files, "terms.jsonl": new TextEncoder().encode('{"id":"t"}\n') }),
    ).toThrow("terms.jsonl line 1");
  });

  it("carry segments and entries' variants (v3); v2 bundles read without", () => {
    const [first, ...rest] = contentful.entries;
    if (!first) throw new Error("fixture has entries");
    const variant = {
      id: "v1",
      name: "VIP",
      segments: ["vip", "eu"],
      documents: { DRAFT: { "*": { headline: "Hi VIP" } }, PUBLISHED: { "*": { headline: "Hi" } } },
    };
    const bundle: Bundle = {
      ...structuredClone(contentful),
      environment: {
        ...contentful.environment,
        segments: [
          { apiId: "vip", name: "VIP" },
          { apiId: "eu", name: "EU", description: "Europe" },
        ],
        maxVariantsPerEntry: 5,
      },
      entries: [{ ...first, variants: [variant] }, ...rest],
    };
    const files = bundleFiles(bundle);
    const read = readBundle(files);
    expect(read.entries[0]?.variants).toEqual([variant]);
    expect(read.environment.segments?.map((segment) => segment.apiId)).toEqual(["vip", "eu"]);
    expect(read.environment.maxVariantsPerEntry).toBe(5);

    const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
    const v2 = readBundle({
      ...bundleFiles(contentful),
      "manifest.json": new TextEncoder().encode(JSON.stringify({ ...manifest, version: 2 })),
    });
    expect(v2.entries.every((entry) => entry.variants === undefined)).toBe(true);
    expect(v2.environment.segments).toBeUndefined();
    const broken = JSON.stringify({ ...first, variants: [{ id: "v", documents: {} }] });
    expect(() =>
      readBundle({ ...files, "entries.jsonl": new TextEncoder().encode(`${broken}\n`) }),
    ).toThrow("entries.jsonl line 1 has variants");
  });

  it("carry who may fetch an asset (v5), and refuse a visibility they don't know", () => {
    const [first, ...rest] = contentful.assets;
    if (!first) throw new Error("fixture has assets");
    const files = bundleFiles({
      ...structuredClone(contentful),
      assets: [{ ...first, visibility: "private" }, ...rest],
    });
    const read = readBundle(files);
    expect(read.assets[0]?.visibility).toBe("private");
    expect(read.assets.slice(1).every((asset) => asset.visibility === undefined)).toBe(true);
    const unknown = JSON.stringify({ ...first, visibility: "secret" });
    expect(() =>
      readBundle({ ...files, "assets.jsonl": new TextEncoder().encode(`${unknown}\n`) }),
    ).toThrow("assets.jsonl line 1 has a visibility");
  });

  it("carry translated components (v4), and give older bundles' items ids by position", () => {
    const quote: ModelDef = {
      id: "mdl_quote",
      apiId: "Quote",
      pluralApiId: "Quotes",
      displayName: "Quote",
      kind: "component",
      fields: [
        { ...field("fld_text", "text", "text"), localized: true },
        field("fld_author", "author", "string"),
      ],
    };
    const page: ModelDef = {
      id: "mdl_page",
      apiId: "Page",
      pluralApiId: "Pages",
      displayName: "Page",
      kind: "model",
      fields: [
        {
          ...field("fld_blocks", "blocks", "component"),
          list: true,
          config: { allowedComponentIds: ["mdl_quote"] },
        },
      ],
    };
    const schema: SchemaSnapshot = { models: [quote, page], enumerations: [] };
    const item = (id: string, data: Record<string, unknown>) => ({ id, component: "Quote", data });
    // An importer's views: the same blocks in each locale, German without its own second text.
    const documents = bundleStageDocuments(
      schema,
      page,
      {
        en: { blocks: [item("a", { text: "One", author: "Ada" }), item("b", { text: "Two" })] },
        de: { blocks: [item("a", { text: "Eins", author: "Ada" }), item("b", {})] },
      },
      "en",
      "page-1",
    );
    expect(documents).toEqual({
      "*": { blocks: [item("a", { author: "Ada" }), item("b", {})] },
      en: { blocks: [item("a", { text: "One" }), item("b", { text: "Two" })] },
      de: { blocks: [item("a", { text: "Eins" }), item("b", {})] },
    });
    // Reading them back: each locale's own view, without fallbacks.
    expect(bundleLocaleView(schema, page, documents, "de", "en")).toEqual({
      blocks: [item("a", { text: "Eins", author: "Ada" }), item("b", {})],
    });

    // Version 3: no ids, inner values in "*". Ids come from the place, the same in every stage
    // and run; the inner values are the default locale's.
    const old: BundleEntry = {
      id: "page-1",
      model: "Page",
      documents: {
        DRAFT: { "*": { blocks: [{ component: "Quote", data: { text: "One" } }] }, de: {} },
        PUBLISHED: { "*": { blocks: [{ component: "Quote", data: { text: "One" } }] } },
      },
    };
    const withIds = withBundleItemIds(schema, old);
    const ids = Object.values(withIds.documents).map(
      (stage) => (stage["*"]?.blocks as { id: string }[] | undefined)?.[0]?.id,
    );
    expect(ids[0]).toMatch(/^cmp_[a-z0-9]{12}$/);
    expect(ids).toEqual([ids[0], ids[0]]);
    expect(withBundleItemIds(schema, old)).toEqual(withIds);
    const draft = withIds.documents.DRAFT ?? {};
    expect(bundleLocaleView(schema, page, draft, "en", "en")).toEqual({
      blocks: [item(ids[0] ?? "", { text: "One" })],
    });
    expect(bundleLocaleView(schema, page, draft, "de", "en")).toEqual({
      blocks: [item(ids[0] ?? "", {})],
    });
  });
});

const field = (id: string, apiId: string, type: ModelDef["fields"][number]["type"]) => ({
  id,
  apiId,
  displayName: apiId,
  type,
  list: false,
  required: false,
  unique: false,
  localized: false,
  visibility: "readWrite" as const,
  filterable: false,
  searchable: false,
});

describe("mergeSchemas", () => {
  const live: SchemaSnapshot = {
    models: [
      {
        id: "mdl_live_post",
        apiId: "BlogPost",
        pluralApiId: "BlogPosts",
        displayName: "Post",
        kind: "model",
        fields: [
          field("fld_live_title", "title", "string"),
          field("fld_live_extra", "extra", "int"),
        ],
      },
    ],
    enumerations: [
      {
        id: "enm_live_tags",
        apiId: "BlogPostTags",
        displayName: "Tags",
        values: [{ id: "val_live_news", apiId: "news", displayName: "News" }],
      },
    ],
  };

  it("adds what's missing, matched by apiId, and keeps what's there", () => {
    const { desired, ops, conflicts } = mergeSchemas(live, contentful.schema);
    expect(conflicts).toEqual([]);
    expect(
      ops.every((op) =>
        ["createModel", "addField", "updateEnumeration", "createEnumeration"].includes(op.op),
      ),
    ).toBe(true);
    expect(applyOps(live, ops)).toEqual(desired);
    const post = desired.models.find((model) => model.apiId === "BlogPost");
    expect(post?.id).toBe("mdl_live_post");
    expect(post?.fields.map((candidate) => candidate.apiId)).toEqual([
      "title",
      "extra",
      "slug",
      "body",
      "author",
      "heroImage",
      "tags",
      "publishDate",
      "readingTime",
      "related",
    ]);
    // References into the live model now point at its id.
    const person = desired.models.find((model) => model.apiId === "Person");
    expect(
      post?.fields.find((candidate) => candidate.apiId === "related")?.config?.allowedModelIds,
    ).toEqual(["mdl_live_post"]);
    expect(
      post?.fields.find((candidate) => candidate.apiId === "body")?.config?.allowedModelIds,
    ).toEqual(["mdl_live_post", person?.id]);
    expect(desired.enumerations[0]?.values.map((value) => value.apiId)).toEqual([
      "news",
      "how_to",
      "release_notes",
    ]);
    // Merging again changes nothing.
    expect(mergeSchemas(desired, contentful.schema).ops).toEqual([]);
  });

  it("reports fields whose types differ", () => {
    const clash: SchemaSnapshot = {
      ...live,
      models: [{ ...live.models[0], fields: [field("fld_x", "title", "text")] } as ModelDef],
    };
    expect(mergeSchemas(clash, contentful.schema).conflicts).toEqual([
      "BlogPost.title is a text here, but a string in the import",
    ]);
  });

  it("adds taxonomies by apiId and points new taxonomy fields at them", () => {
    const withTopics: SchemaSnapshot = {
      ...live,
      taxonomies: [{ id: "tax_live_topics", apiId: "Topics", displayName: "Topics" }],
    };
    const incoming: SchemaSnapshot = {
      models: [
        {
          id: "mdl_doc",
          apiId: "Doc",
          pluralApiId: "Docs",
          displayName: "Doc",
          kind: "model",
          hierarchical: true,
          fields: [
            {
              ...field("fld_topic", "topic", "taxonomy"),
              filterable: true,
              config: { taxonomyId: "tax_topics", leafOnly: true },
            },
            {
              ...field("fld_region", "region", "taxonomy"),
              filterable: true,
              config: { taxonomyId: "tax_regions" },
            },
          ],
        },
      ],
      enumerations: [],
      taxonomies: [
        { id: "tax_topics", apiId: "Topics", displayName: "Topics" },
        { id: "tax_regions", apiId: "Regions", displayName: "Regions" },
      ],
    };
    const { desired, ops, conflicts } = mergeSchemas(withTopics, incoming);
    expect(conflicts).toEqual([]);
    expect(applyOps(withTopics, ops)).toEqual(desired);
    expect(desired.taxonomies?.map((taxonomy) => taxonomy.id)).toEqual([
      "tax_live_topics",
      "tax_regions",
    ]);
    const doc = desired.models.find((model) => model.apiId === "Doc");
    expect(doc?.hierarchical).toBe(true);
    expect(doc?.fields.map((candidate) => candidate.config?.taxonomyId)).toEqual([
      "tax_live_topics",
      "tax_regions",
    ]);
    expect(mergeSchemas(desired, incoming).ops).toEqual([]);
  });
});

describe("links", () => {
  it("maps references, embeds and assets, inside components too, and drops the unmapped", () => {
    const schema: SchemaSnapshot = {
      models: [
        {
          id: "mdl_page",
          apiId: "Page",
          pluralApiId: "Pages",
          displayName: "Page",
          kind: "model",
          fields: [
            { ...field("f1", "parent", "reference"), config: { allowedModelIds: ["mdl_page"] } },
            {
              ...field("f2", "related", "reference"),
              list: true,
              config: { allowedModelIds: ["mdl_page"] },
            },
            { ...field("f3", "body", "richText"), config: { allowedModelIds: ["mdl_page"] } },
            field("f4", "image", "asset"),
            { ...field("f5", "hero", "component"), config: { allowedComponentIds: ["mdl_hero"] } },
          ],
        },
        {
          id: "mdl_hero",
          apiId: "Hero",
          pluralApiId: "Heroes",
          displayName: "Hero",
          kind: "component",
          fields: [
            { ...field("f6", "link", "reference"), config: { allowedModelIds: ["mdl_page"] } },
            field("f7", "photo", "asset"),
          ],
        },
      ],
      enumerations: [],
    };
    const [page] = schema.models;
    if (!page) throw new Error("schema has Page");
    const data = {
      parent: "a",
      related: ["a", "gone"],
      body: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Hi" }] },
          { type: "embed", attrs: { entryId: "gone" } },
        ],
      },
      image: "img",
      hero: { component: "Hero", data: { link: "a" } },
    };
    const ids: Record<string, string> = { a: "new_a", img: "new_img" };
    const maps = { entry: (id: string) => ids[id], asset: (id: string) => ids[id] };
    const embeds = {
      body: {
        type: "doc",
        content: [
          { type: "assetEmbed", attrs: { assetId: "img", alt: "A cat" } },
          { type: "assetEmbed", attrs: { assetId: "gone" } },
          {
            type: "componentEmbed",
            attrs: { id: "cmp_1", component: "Hero", data: { link: "a", photo: "img" } },
          },
        ],
      },
    };
    expect(collectLinks(page, schema, embeds)).toEqual({
      entries: ["a"],
      assets: ["img", "gone", "img"],
      terms: [],
    });
    expect(mapLinks(page, schema, embeds, maps)).toEqual({
      body: {
        type: "doc",
        content: [
          { type: "assetEmbed", attrs: { assetId: "new_img", alt: "A cat" } },
          {
            type: "componentEmbed",
            attrs: { id: "cmp_1", component: "Hero", data: { link: "new_a", photo: "new_img" } },
          },
        ],
      },
    });
    expect(collectLinks(page, schema, data)).toEqual({
      entries: ["a", "a", "gone", "gone", "a"],
      assets: ["img"],
      terms: [],
    });
    expect(mapLinks(page, schema, data, maps)).toEqual({
      parent: "new_a",
      related: ["new_a"],
      body: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Hi" }] }],
      },
      image: "new_img",
      hero: { component: "Hero", data: { link: "new_a" } },
    });
  });

  it("maps taxonomy term ids when given a term map, and keeps them otherwise", () => {
    const tagged = {
      id: "mdl_tagged",
      apiId: "Tagged",
      pluralApiId: "Taggeds",
      displayName: "Tagged",
      kind: "model" as const,
      fields: [
        { ...field("f1", "topic", "taxonomy"), config: { taxonomyId: "tax_t" } },
        { ...field("f2", "tags", "taxonomy"), list: true, config: { taxonomyId: "tax_t" } },
      ],
    };
    const schema: SchemaSnapshot = { models: [tagged], enumerations: [] };
    const data = { topic: "t1", tags: ["t1", "t2"] };
    expect(collectLinks(tagged, schema, data).terms).toEqual(["t1", "t1", "t2"]);
    const none = () => undefined;
    expect(mapLinks(tagged, schema, data, { entry: none, asset: none })).toEqual(data);
    expect(
      mapLinks(tagged, schema, data, {
        entry: none,
        asset: none,
        term: (id) => (id === "t1" ? "trm_new" : undefined),
      }),
    ).toEqual({ topic: "trm_new", tags: ["trm_new"] });
  });
});

describe("schema inference", () => {
  it("infers models from a JSON sample", () => {
    const { schema } = inferSchemaFromJson({
      products: [
        {
          sku: "A-1",
          name: "Lamp",
          price: 20,
          inStock: true,
          launched: "2026-01-04",
          tags: ["home"],
          dimensions: { width: 10.5, height: 30 },
        },
        {
          sku: "B-2",
          name: "Desk",
          price: 120.5,
          inStock: false,
          url: "https://shop.example/desk",
          description: "A desk.\nSturdy.",
        },
      ],
    });
    const product = schema.models.find((model) => model.apiId === "Product");
    expect(
      product?.fields.map(
        (candidate) => `${candidate.apiId}:${candidate.type}${candidate.list ? "[]" : ""}`,
      ),
    ).toEqual([
      "sku:string",
      "name:string",
      "price:float",
      "inStock:boolean",
      "launched:date",
      "tags:string[]",
      "dimensions:component",
      "url:url",
      "description:text",
    ]);
    expect(product?.titleFieldId).toBe(product?.fields[1]?.id);
    expect(schema.models.find((model) => model.apiId === "ProductDimensions")?.kind).toBe(
      "component",
    );
  });

  it("reads a page's structured data and infers models from it", () => {
    const page = inspectHtml(`<!doctype html><html><head><title>Bread &amp; butter</title>
      <meta name="description" content="A recipe"><meta property="og:type" content="article">
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Recipe","name":"Bread","datePublished":"2026-02-01T08:00:00Z","author":{"@type":"Person","name":"Ana"},"recipeIngredient":["flour","water"]}</script>
      <style>body{}</style></head><body><h1>Bread</h1><p>Knead   well.</p><script>track()</script></body></html>`);
    expect(page).toMatchObject({
      title: "Bread & butter",
      meta: { description: "A recipe", "og:type": "article" },
      headings: ["Bread"],
      text: "Bread Knead well.",
    });
    const { schema } = inferSchemaFromJsonLd(page.jsonLd);
    expect(schema.models.map((model) => `${model.apiId}:${model.kind}`)).toEqual([
      "Recipe:model",
      "Person:component",
    ]);
    expect(
      schema.models[0]?.fields.map((candidate) => `${candidate.apiId}:${candidate.type}`),
    ).toEqual([
      "name:string",
      "datePublished:datetime",
      "author:component",
      "recipeIngredient:string",
    ]);
  });

  it("maps every source's pasted export to a schema", () => {
    expect(
      schemaFromExport("contentful", fixture("contentful-export.json")).schema.models,
    ).toHaveLength(2);
    expect(schemaFromExport("wordpress", fixture("wordpress.xml")).schema.models).toHaveLength(5);
    expect(schemaFromExport("sanity", fixture("sanity.ndjson")).schema.models).toHaveLength(6);
    const strapi = JSON.parse(fixture("strapi.json"));
    expect(
      schemaFromExport(
        "strapi",
        JSON.stringify({
          contentTypes: strapi["/api/content-type-builder/content-types"],
          components: strapi["/api/content-type-builder/components"],
        }),
      ).schema.models,
    ).toHaveLength(6);
    expect(
      schemaFromExport("payload", JSON.stringify(JSON.parse(fixture("payload.json")).config)).schema
        .models,
    ).toHaveLength(10);
    expect(() => schemaFromExport("contentful", "{nope")).toThrow(
      "The Contentful export isn't valid JSON",
    );
  });
});
