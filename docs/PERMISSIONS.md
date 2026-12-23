# Permissions

Who may do what in a project: **roles** hold **permissions**; a custom role can also have **content rules** (which entries its members may act on) and **field access** (which fields they can't see or change). API tokens follow the same model. Everything here is enforced by the backend on every path: the Studio, GraphQL, REST, the live client, MCP, exports, bulk actions and scheduled publishing. The Studio only hides what the server would refuse anyway.

## Roles and permissions

Every project starts with six **system roles**; they can't be changed or deleted:

| Role        | Permissions                                                           |
| ----------- | --------------------------------------------------------------------- |
| Owner       | everything                                                            |
| Admin       | everything                                                            |
| Developer   | everything except _Administer the project_ and _Manage members_       |
| Editor      | every content permission, and _See settings_                          |
| Contributor | _Read content_, _Create entries_, _Change drafts_, and _See settings_ |
| Viewer      | _Read content_                                                        |

**Custom roles** (Settings → Roles → Create role) hold any set of permissions, always including _Read content_. The content permissions are:

| Permission        | Allows                                 |
| ----------------- | -------------------------------------- |
| `content:read`    | reading entries, versions and comments |
| `content:create`  | creating entries                       |
| `content:update`  | editing drafts and assets              |
| `content:delete`  | deleting entries                       |
| `content:publish` | publishing and unpublishing            |

A custom role can also be limited to some stages to publish to (see [Stages](./PUBLISHING.md#stages)). Instance owners and admins pass every check in every project.

Replacing an asset's file needs `content:update`. Once entries outside DRAFT use the asset, it also takes the right to publish each of them in the stages they use it in: `content:publish`, the role's stages and its content rules all count ([ASSETS.md](./ASSETS.md#replacing-a-file)). Changing who can fetch an asset always needs `content:publish`, and the same rights where the asset is live. A role with content rules or limited fields can make a file less visible, never more ([ASSETS.md](./ASSETS.md#private-assets)).

## Content rules

A custom role's permissions are its **ceiling**. Content rules narrow them per action:

- An action **no rule names** works as the permission says, everywhere.
- Once at least one rule names an action, members may do it **only where one of those rules matches**.
- Rules never grant anything: a rule naming _Publish_ does nothing for a role without `content:publish`.

Each rule has:

- **Actions:** Read, Read versions, Create, Update, Delete, Publish, Unpublish, Move in workflow (`transition`), Comment.
- **Models, Locales, Stages, Environments:** each empty means "every". Stages apply to Read, Read versions, Publish and Unpublish (the stage read, published to or unpublished from); the other actions act on drafts, so stages don't limit them.
- **Conditions** (_Only when_): tests on the entry's own fields, all of which must hold. A rule with conditions names exactly one model. Operators: **is**, **is not** and **is one of**; on list and reference fields, _is_ and _is one of_ match when any item does (Hygraph's `_some`), and _is not_ when none does. Fields that can be tested: text-like (string, slug, email, URL), numbers, booleans, dates, enumerations (by value apiId) and references (by entry id).

**Conditions on localized fields are evaluated in the locale being acted on**, with that locale's fallbacks for reads. Editing the German version of a post judges the German values; publishing several locales checks each one. Hygraph can't filter permissions on localized fields; Zelto can.

**A locale brings its configured fallbacks with it.** Someone who may read German also sees what German falls back to where a translation is missing, as readers of the site do. Any other locale a request lists (`locales: [de, en]`) has to be readable itself, or it's skipped.

How each action is judged:

| Action             | Judged on                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Read               | the entry in the stage and locale read; entries that don't match are left out of every list and answer "not found" |
| Read versions      | each published revision or draft snapshot, in its own locale and stage; it takes Read as well (below)              |
| Create             | the new entry in its locale                                                                                        |
| Update             | the draft in the locale edited, both before and after the edit: an edit can't move an entry out of its rules       |
| Publish, Unpublish | every locale published or unpublished, in the target (or source) stage                                             |
| Delete             | every locale of the draft                                                                                          |
| Comment            | at least one locale of the draft                                                                                   |
| Move in workflow   | the entry as a workflow passes it, with its own step rules on top                                                  |

When a stage holds none of the locales named, Publish and Unpublish are judged on every locale the entry has there. An entry with only shared values in a stage belongs to no single locale, so a rule limited to some locales doesn't cover it. Variants are judged in the locales they have content in themselves (below). Adding an entry to a [release](./PUBLISHING.md#releases) is judged like doing its action right away.

Some actions touch more than one of these:

- **An entry's history** needs Read versions and Read on what the version holds, and Read on the entry as it is now, in its draft or in the version's stage: an entry that leaves someone's rules takes its history along.
- **Copying** (Duplicate, Copy to…, Copy to all locales, templates) reads what it copies. Only the locales the role can read are copied, and fields hidden from it are left out; an entry it can't read at all can't be copied.
- **Moving an entry in a tree** needs Update in every locale of the draft, and Read on the new parent. So does importing one to its place in a tree.
- **[Variants](./VARIANTS.md)** are judged in the locales they have content in: publishing, unpublishing, and Update for renaming, retargeting or deleting one. When the variant is published, retargeting also needs Publish and deleting Unpublish, in each stage it's in. Where the entry itself has nothing in the locale, conditions are tested on the values it shares with every locale and the variant's own. A variant with only shared values is judged in every locale the entry has.
- **The trash** is judged on the content the entry was deleted with. It lists an entry to those who can read its draft in some locale, with the title only where they can read it. Restoring and deleting forever need Delete; bringing back a published state also needs Publish in each stage and locale that comes back. When a field the entry had a value for, or its model, has been deleted meanwhile, only rules without conditions cover it.

### Example

_Editors in Germany can edit and publish only German content of Posts in category News._

Create a custom role _German news desk_ with _Read content_, _Change drafts_ and _Publish_, then under **Access → Content rules** add one rule:

- Actions: Update, Publish, Unpublish
- Models: Post
- Locales: German (de)
- Only when: _Category_ **is** _News_

Members of this role can still read every post (no rule names Read), but they can save and publish a post only in German, only while its German category is News, and they can't change that category to something else. Add a second rule with the action Read and the same condition to hide everything else from them as well.

In code (the shape `roles.create` and `roles.update` take):

```ts
contentRules: [
  {
    actions: ["update", "publish", "unpublish"],
    modelIds: ["mdl_post"],
    locales: ["de"],
    where: [{ fieldId: "fld_category", op: "eq", value: "News" }],
  },
],
```

Rules store stable model and field ids, so renaming an apiId never breaks them. Enumeration values are stored by apiId: rename a value and update the rules that name it.

## Field access

Per custom role and model, any field can be:

- **Visible:** the default.
- **Read-only:** shown and returned, but no write may change it. A write that sends it unchanged (as the Studio's forms do) is fine; a write that changes it fails with `FORBIDDEN` and `details.field`, naming the field. The rest of an edit that leaves the field alone goes through.
- **Hidden:** never returned and never writable. Hidden fields are left out of the Studio editor and lists, search results (a hit that only a hidden field matched is dropped), versions and comparisons, exports, find & replace, comments on that field, the REST API (the field isn't in the output), GraphQL (the field resolves to `null`, a two-way reference to an empty list), the live client, MCP and what the Copilot and agents read. They can't be filtered, sorted or ordered on, in saved views either. An edit that gives a hidden field a value fails, even with the value it already has; one that sends it empty leaves it as it is.

What's derived from a hidden field is hidden too: an entry's path when its slug is, the data of a hidden remote field (nothing is fetched for it), and [semantic search](./SEMANTIC-SEARCH.md) on a model with a hidden searchable field. A path is also left out when a parent page can't be read.

Field access is set on a model's own fields. To limit what's inside a component, limit the field that holds it.

Publishing isn't a field write: a member may publish an entry whose read-only or hidden fields someone else filled. Restoring a whole version leaves the fields the member can't change as they are.

When a value the member can't see (a hidden field, or a locale they can't read) keeps an entry from being saved, published or restored, the error says so, without the field or its value.

## API tokens

An API token holds its own permissions and stages (**Settings → API tokens**). It can also **follow a custom role**: it then gets that role's content rules and field access, and its permissions must be ones the role has. It publishes only to the stages the role may publish to, as the role is now. A token whose role has been deleted doesn't work; a role that tokens follow can't be deleted until they're revoked or moved. When a role loses a permission, the tokens that follow it lose it too, and a token left with none is revoked. Giving the permission back to the role doesn't give it back to them.

Preview tokens (the Studio's side-by-side preview and shared preview links) follow the creating member's role when it has content rules or field access, so a preview never shows more than its creator can see. They end when their creator [gets another role](#when-someone-leaves-a-project).

An [MCP connection](./MCP.md) acts for the person who approved it. Every request has at most the permissions, content rules, field access and publish stages that person has at that moment.

## When someone leaves a project

Removing a member, or leaving, takes effect at once. So does losing the SCIM group that granted the project. It ends what acts for that person there: their preview tokens and shared preview links, the MCP connections they approved, and their playground and app session tokens. The invitations they sent and nobody used yet are deleted. The other API tokens they created belong to the project and keep working; revoke them under **Settings → API tokens** if that person kept a copy.

Giving a member another role ends their short-lived tokens too: previews, shared preview links, app sessions and playground tokens. An open Studio replaces its preview and app session tokens at once, with the new role, and loads the apps on the page again. Links and playground tokens have to be made again. Their MCP connections and invitations stay, limited to what they may do now. A SCIM group that changes someone's role does the same.

So does editing a custom role, for every member who holds it, when the edit takes away a permission or a publish stage, or changes the content rules or field access. Renaming a role or adding permissions ends nothing.

## Nobody hands out more than they have

Creating or changing a role, giving a role to a member or invitation, changing or removing a member, and creating a token all check the caller's own access:

- The new role's permissions (and publish stages) must be ones the caller holds. A token publishes only to stages its creator could publish to when they made it ([Stage permissions](./PUBLISHING.md#stage-permissions)).
- If the caller's own role has rules for an action the new role's permissions allow, the new role must have rules for it too, and **every one of them must fit inside one of the caller's**: the same or fewer models, locales, stages and environments, and at least the same conditions.
- Every field hidden from the caller must be hidden in the new role; every field read-only for the caller must be read-only or hidden.

So a member limited to German content can create a role limited to German Posts, but not one limited to nothing, and they can't mint a token without a role. Changing an existing role also needs the caller's access to cover what the role allows now, and changing or removing a member needs it to cover what the member's role allows. Anyone may leave a project themselves, except its last owner.

An invitation is checked again when it's used: it works only while the person who sent it may still manage members and give its role.

### What a limited role can't set up

Some settings send content somewhere, or decide what the rules apply to. `settings:write` or `schema:write` isn't enough for them.

These take `content:read` and a role **without content rules or limited fields**, because they hand out content whoever sets them up must be able to read. A token must also read every stage of its environment, `DRAFT` included, and not follow a limited role:

- [webhooks](./WEBHOOKS.md#who-can-set-them-up) that include entry data, and `zelto listen`;
- the [data warehouse export](./DATA-EXPORT.md);
- a [search engine sync](./SEARCH.md#external-search-engines) that follows no role. A limited role can set up one that follows a role no broader than itself;
- [translation connectors](./TRANSLATION-FILES.md#webhook-connectors), which receive the texts others translate;
- adding or changing a [remote source](./REMOTE-CONTENT.md#remote-sources), which receives the entry values its requests name. Its debug log shows requests and responses only to people who meet the same rule;
- changing [public access](./CONTENT-API.md#public-access-without-a-token);
- adding a [preview URL](./CONTENT-API.md#previews) that takes `{token}` or a field's value, or changing its address: whoever opens the preview sends what they can read there.

These can't be done with a role that has content rules or limited fields:

- cloning an environment or changing its API ID: rules name environments by API ID;
- deleting an environment, or a [stage](./PUBLISHING.md#stages) that holds entries: that deletes or unpublishes all of them;
- changing which [locales](./LOCALIZATION.md) fall back to which, or adding or removing a locale with fallbacks: reading a locale reads its fallbacks too. Changing names, and adding or removing locales without fallbacks, stay possible;
- applying schema changes: rules and limited fields are defined by the schema. Proposing a change stays possible, for someone else to review and apply;
- adding, changing, restoring or deleting a [custom validator](./CUSTOM-VALIDATORS.md): validators run on whole entries. Testing one on sample values stays possible;
- installing an [app](./APPS.md) or changing its settings and environments: everyone who uses it lends it their own access.

The same holds for `zelto apply`, the Management API and tokens that follow such a role. Previews, shared preview links and apps already installed stay available to limited roles, with their own access.

## Limits

- Up to 50 rules per role, 10 conditions per rule and 500 field access entries.
- Conditions test a model's own top-level fields, not fields inside components.
- Read filtering happens after a page is read: a page of results (Studio list, GraphQL, REST) can hold fewer entries than asked for while more remain. Keep paging until the end.
- The trash lists the 200 entries deleted last that the role can read. For a limited role it looks at the latest 2,000 deleted entries at most, and at fewer when their content is very large. The page says when there may be older ones.
- The tree view counts the children the role can read. When a level has too many to check for a rule with conditions, it leaves the count out.
- On the project home, a limited role's entry counts per model cover the entries it can read among the 500 edited last. Counts that would take reading everything aren't shown to it: entries per stage, and entries tagged with a term.
- The OpenAPI document and the GraphQL schema still describe hidden fields; their values are never returned.
- Content rules apply to members with custom roles and to tokens that follow one. System roles, instance owners and admins aren't limited by them.
