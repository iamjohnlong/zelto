# Semantic search

Semantic search finds entries by meaning, not just by the words they share (AI-06). It powers the `_similar` filter and the `related` field of the Content API, the **Semantic** mode of the Studio's ⌘K search, **Suggested** entries in the reference picker, and the Copilot's `searchContent` tool for answering questions about your content. It's off until you set up an embedding provider and turn it on per environment under **Settings → Search**.

## Providers and setup

Anthropic has no embeddings API, so semantic search uses a provider of its own, set by env vars on the Convex deployment:

| Variable                      | What it does                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------------- |
| `ZELTO_EMBEDDINGS_PROVIDER`   | `openai` or `voyage`. Unset: semantic search is off everywhere.                                    |
| `OPENAI_API_KEY`              | The OpenAI key (provider `openai`).                                                                |
| `VOYAGE_API_KEY`              | The Voyage AI key (provider `voyage`).                                                             |
| `ZELTO_EMBEDDINGS_MODEL`      | The model; `text-embedding-3-small` (OpenAI) or `voyage-3.5` (Voyage) by default.                  |
| `ZELTO_EMBEDDINGS_DIMENSIONS` | The vector size: 1024 by default; one of 128, 256, 512, 768, 1024, 1408, 1536, 2048, 3072, 4096.   |
| `ZELTO_EMBEDDINGS_BASE_URL`   | Provider `openai` only: any OpenAI-compatible server, such as a self-hosted Ollama (key optional). |

```bash
npx convex env set ZELTO_EMBEDDINGS_PROVIDER openai
npx convex env set OPENAI_API_KEY sk-…
```

Then open **Settings → Search**, turn on **Index content for semantic search**, and pick the models to index (every model with searchable fields by default). Turning it on indexes the existing entries in the background; the card shows the progress.

A model other than OpenAI's `text-embedding-3` family answers in its own vector size: set `ZELTO_EMBEDDINGS_DIMENSIONS` to it. Changing the provider or model re-embeds everything on the next **Reindex**.

**Trying it without a key.** `node scripts/dev/mock-embeddings.mjs` serves an OpenAI-compatible embeddings API on `http://127.0.0.1:4546/v1` whose vectors are hashed bags of words: texts that share words come out close, which is enough to try every feature locally. Point a local deployment at it with `ZELTO_EMBEDDINGS_PROVIDER=openai`, any `OPENAI_API_KEY` and `ZELTO_EMBEDDINGS_BASE_URL=http://127.0.0.1:4546/v1`, and remove those variables afterwards. The embedding calls don't go through the remote-source private-address guard, so nothing else needs to be allowed.

## What's indexed

- An entry's **searchable** fields (String, Text, Markdown, Slug and Rich text marked Searchable in the schema), the same text full-text search uses, including searchable fields inside its blocks. A model whose only searchable fields are inside blocks is indexed too.
- One document per entry, stage and locale: the locale's localized fields (inside blocks too) together with the entry's non-localized ones. Drafts and every published stage are indexed, so the Studio finds drafts and the API finds what's published.
- Text is split into paragraphs of about 1,000 characters, each embedded on its own; an entry ranks by its closest paragraph.

Vectors live in the [Convex RAG component](https://www.convex.dev/components/rag), in one namespace per environment, stage and locale, filtered by model.

**Keeping up.** The index follows the [change feed](./CONTENT-API.md): every recorded entry change queues a sync, which embeds the entries changed since the last one (10 at a time), drops documents that are gone (unpublished, trashed, models deselected) and moves on. Text that didn't change isn't embedded again. Failed syncs retry with backoff (10 seconds, doubling, up to 30 minutes), and a sweep every 10 minutes restarts syncs that stopped. If changes were dropped from the feed before the index read them (past its retention), a backfill catches up.

**Backfill and Reindex.** Turning semantic search on, or choosing other models, walks every entry of the environment and then drops vectors of entries that no longer exist. **Reindex** does the same but re-embeds every document; use it after changing which fields are searchable, or the provider or model.

## `_similar` in the Content API

```graphql
{
  posts(
    where: {
      _similar: { text: "how do I cache content at the edge?" }
      publishedOn_gte: "2026-01-01"
    }
  ) {
    title
  }
  post(where: { slug: "launch" }) {
    related(first: 3) {
      ... on Post {
        title
      }
    }
  }
}
```

```bash
curl -G "$CONVEX_SITE_URL/rest/v1/posts" \
  -H "Authorization: Bearer $ZELTO_TOKEN" \
  --data-urlencode 'where={"_similar":{"id":"<entry id>","limit":10}}'
```

- `_similar` takes `{ text }` (up to 2,000 characters) or `{ id }` ("more like this"; the entry itself is left out, and the reader must be able to read it). REST also takes plain text: `{"_similar":"…"}`.
- `limit` (default 50, at most 200) is how many of the closest entries the rest of the filter sees; `threshold` (-1 to 1, cosine similarity) drops weaker matches.
- Without `orderBy` the closest come first; with it, that order applies to the closest entries.
- Other filters and content permissions apply as usual: entries a role can't read never come back and don't count toward `limit`, and only locales it can read are searched.
- Similarity is worked out on all of an entry's searchable text. A role with [hidden fields](./PERMISSIONS.md#field-access) among a model's searchable ones can't search that model by meaning: `_similar` isn't one of its filters, `related` leaves the model out, and the Studio doesn't offer it.
- `_similar` belongs at the top level of a filter, not inside `AND`, `OR` or `NOT`.
- `related(first: 5, models: ["Post"])` on entries of searchable models: the closest entries of any (or the named) indexed models, at most 20.

**HTTP only.** Vector search runs in Convex actions, so the `/graphql` and `/rest/v1` endpoints run it first and then the query with the ranked ids, the way [remote fields](./REMOTE-CONTENT.md) resolve. Live queries (`@zelto/client` subscriptions), mutations and the Studio's playground answer `SEMANTIC_SEARCH_UNAVAILABLE`.

**Errors.** `SEMANTIC_SEARCH_DISABLED` (REST 409) when no provider is set up, it's off in the environment, the model isn't indexed, or the token's role hides text it compares; `SEMANTIC_SEARCH_LIMITED` (REST 429) past the [limits](#costs-and-limits); `SEMANTIC_SEARCH_FAILED` (REST 502) when the provider fails.

## In the Studio

- **⌘K → Semantic**: with semantic search on, the command menu has a Semantic toggle that searches drafts by meaning across every indexed model. What's typed then goes to the embedding provider, so an agent working the page ([AI.md](./AI.md#agents-on-the-page)) needs your yes to turn it on or to type there while it's on.
- **Suggested references**: the reference picker lists entries of the field's models closest to the entry being edited (from its saved text), before you type a search.
- **Copilot**: `searchContent` retrieves the closest entries, with excerpts, to answer questions about your content as the person using it may read it.

## Costs and limits

- Every embedding call is metered as the `embeddings` AI feature and counts toward the project's AI budget ([USAGE.md](./USAGE.md)). Indexing embeds each changed document once per stage and locale; a text search embeds the query; `_similar: { id }` and `related` reuse the stored vectors when the entry is indexed. With `text-embedding-3-small`, a million tokens (roughly 3,000 long articles) cost about $0.02.
- One request runs at most 25 lookups: each `_similar` is one, and so is `related` on each entry it returns. Requests [without a token](./CONTENT-API.md#public-access-without-a-token) also have a limit of their own, `ZELTO_RATE_LIMIT_PUBLIC_SEMANTIC`: 60 lookups a minute per client IP by default, and ten times that for an environment.
- Convex vector search returns at most 256 paragraphs per namespace, so `_similar` considers at most 200 entries.
- Without a provider nothing is embedded or queued; changes made meanwhile are caught up by the sweep once one is set up.
