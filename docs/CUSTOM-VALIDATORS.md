# Custom validators

When the built-in validations (required, unique, lengths, patterns, ranges, item counts) aren't enough, write the check yourself: a TypeScript (or JavaScript) function that the server runs on a field's value, in a sandbox, every time an entry is saved or published. An ISBN check digit, a date range across two fields, a URL that must point at your own domain, tags that can't repeat the title.

## Writing one

Settings → **Validators** → **New validator**. A validator has a name, a description for the people picking it, when it runs (on save, on publish, or both) and its code, which exports a function named `validate`:

```ts
interface Context {
  /**
   * The whole entry as the API returns it (in the locale being checked), by
   * field apiId.
   */
  entry: Record<string, unknown>;
  field: {
    apiId: string;
    displayName: string;
    type: string;
    list: boolean;
    path: string;
  };
  model: string;
  locale: string;
  mode: "draft" | "publish";
}

export function validate(value: unknown, context: Context) {
  const digits = String(value).replace(/-/g, "");
  if (!/^\d{13}$/.test(digits)) return "An ISBN has 13 digits";
  const sum = [...digits].reduce(
    (total, d, i) => total + Number(d) * (i % 2 ? 3 : 1),
    0,
  );
  return sum % 10 === 0 || "The check digit is wrong";
}
```

`validate` gets the field's value (a list field gets the whole list) and returns its verdict:

| Returns               | Means                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `true` (or nothing)   | the value passes                                                                                                                        |
| a string              | it fails, with that message                                                                                                             |
| `false`               | it fails, with a generic message naming the validator                                                                                   |
| `[{ path, message }]` | problems inside the value: `path` is `"[2]"` for a list item, `"title"` for a component's field, `""` for the value itself; `[]` passes |

The **Test** tab runs the code in the editor, saved or not, on a sample value and entry, in the same sandbox and with the same limits, and shows the verdict and how long it took. Each save is a new version; **Versions** shows them and restores an earlier one (as a new version).

## Using one

In the schema, open a field: **Custom validation** lists the environment's validators; pick one or more. They run on every value of the field, inside components too. Empty values (absent, `null`, `""`, `[]`) are left to **Required**, and fields hidden by a [condition](./SCHEMA.md#conditional-fields) aren't checked, as with the built-in validations.

- **On save**: a draft whose value fails can't be saved (`VALIDATION_FAILED`, with the field's path, like any other validation error). Every save path checks it: the Studio, the Content API's mutations, imports, MCP.
- **On publish**: the problems join every other reason a publish fails, all reported at once, per locale for localized fields.

A validator that a field uses can't be deleted. Validators belong to an environment, like the schema: cloning an environment copies them, and they're part of [settings as code](./SCHEMA-AS-CODE.md#settings) (`validators`, and fields name them in `validations.custom`). Creating, changing, restoring and deleting them needs `schema:write` and a role without [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up), since a validator runs on whole entries; anyone who can read content can see them.

## The sandbox

Validators run in [QuickJS](https://github.com/quickjs-ng/quickjs), a separate JavaScript engine compiled to WebAssembly, inside the same Convex mutation as the save or publish. So the verdict is part of the write's transaction: there's no window where content changes between the check and the write, and no separate action or token is needed.

- **No access to anything.** The code sees the ECMAScript built-ins and the JSON it's given: no `fetch`, network, timers, modules (`import` fails), file system, environment variables, Convex functions or database, and no way to reach the host's objects. Values cross the boundary as JSON, both ways.
- **Fresh every time.** Each write gets its own engine instance and fresh memory, and each call its own global scope, so nothing leaks between validators, calls or entries.
- **Limits.** About 40 ms of work per call (counted in engine steps rather than wall time, so the same validator gets the same verdict whatever the server's load), about 200 ms for all the validators of one write, about 8 MB of memory and a bounded stack. A validator that goes over fails the value with "couldn't check this: it took too long" (or "used too much memory"); so does one that throws, or returns something other than a verdict. Results are capped at 50 problems of 500 characters each.
- **Must be synchronous.** `validate` can't be `async`; there's nothing to wait for.
- **Cost.** Starting an engine instance takes about a millisecond (the WebAssembly module is compiled once per server isolate); a simple validator runs in well under a millisecond. In the Studio's test runner a typical run, engine start included, takes 10–15 ms on a local backend.

TypeScript is compiled with [Sucrase](https://github.com/alangpierce/sucrase), which strips types without checking them, when the validator is saved; a syntax error, or code without `validate`, can't be saved.
