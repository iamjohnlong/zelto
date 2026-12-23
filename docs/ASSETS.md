# Assets

The asset library holds an environment's files: images, videos, audio and documents. This page covers how to organise them, see where they're used, replace files, keep files private, and the AI helpers. Uploading, image transforms and focal points for crops are covered in [CONTENT-API.md](./CONTENT-API.md).

## Organising the library (AST-04)

### Folders

- Each environment has a folder tree. An asset sits in one folder or in the root ("Unfiled").
- Folders nest up to 8 levels deep, and names are unique among siblings (case-insensitive).
- In the Studio's sidebar:
  - **+** creates a folder inside the selected one, or at the top level.
  - The **⋯** menu renames, adds a subfolder, moves a folder to the top level, or deletes it.
  - Drag assets onto a folder to move them. When you drag a ticked asset, every ticked asset moves with it. Drag a folder onto another to nest it.
  - "All assets" shows everything, and "Unfiled" shows files outside folders.
- Deleting a folder never deletes files: its files and subfolders move up one level. The API refuses to delete a non-empty folder unless you pass `moveContentsUp`.
- Uploads go into the folder you're viewing.
- Folders aren't copied when an environment is cloned: cloned assets land in the root.

### Tags

- Tags are free-form, and an asset can have up to 32.
- Tags are stored in lower case with single spaces, so "Blue Sky" becomes "blue sky".
- The tag field suggests the library's existing tags as you type, and offers to add new ones.
- The toolbar's **Tags** filter lists every tag with its count and shows assets that have _any_ of the ticked tags.
- Text search also matches tags.
- In bulk, tick assets, then use **Tags → Add tags…** or **Remove tags…**.

### Saved searches

- **Saved** stores the current filters under a name: folder, tags, type, search text and upload dates.
- A saved search is either personal or shared with the project. Sharing needs the _Change drafts_ permission (`content:update`).
- You can delete your own saved searches, and shared ones if you can change drafts.

### Bulk actions

Tick assets with their checkbox. The list view also has a "select all shown" box. A bar then offers:

- **Move to** a folder;
- adding or removing **Tags**;
- **Suggest tags** with AI (see below);
- **Delete**.

## Where an asset is used

An asset's details show **Used in**: every entry whose asset fields hold it, inside components too, at any depth. Each row shows:

- the field path (for example `SEO › OG image`);
- the stages that use it (Draft, Published, …);
- the locales, for localized fields.

Files embedded in rich text count too, also in the rich text of an entry's [variants](./VARIANTS.md). **Used in** also lists entries whose rich text embeds one of those entries, because the asset appears wherever that embed is shown. Entries you aren't allowed to read are counted but not named.

Usage is tracked in the `assetUsages` table. Every content write rebuilds it, together with the entry's other index rows. What was written before it was tracked is counted [after an upgrade](./SELF-HOSTING.md#upgrading).

## Replacing a file

**Replace file** in an asset's details uploads a new file into the same asset. The asset keeps:

- its id;
- its stable URL;
- its folder, tags, alt texts and titles;
- every entry that uses it.

Size, hash, dimensions, preview and dominant color follow the new file. A computed focal point is recalculated, while one you chose yourself is kept.

- The new file must be the same kind as the old one (an image for an image), so entries' allowed file types still fit.
- Replacing needs _Change drafts_ (`content:update`). Once an entry in any stage other than DRAFT uses the asset, the new file shows there at once, so replacing it takes what publishing there takes: _Publish_ (`content:publish`), in every stage the asset is live in ([stage permissions](./PUBLISHING.md#stage-permissions)), and for a role with content rules or limited fields, the right to publish each of those entries. Such a role can't replace a file that's live in more than 200 places. This holds for files placed in rich text too. The Studio offers **Replace file** only to those who may.
- A replacement is a fresh upload. A file that an asset or a theme already uses is refused.
- The previous file is kept as history: the latest 10 per asset. URLs already handed out keep working until caches refresh.
- The change feed records the replacement as an asset `update`, which also purges CDN caches.
- The `asset.replace` webhook event fires with the new and previous file's SHA-256 (hex) and the previous file name ([WEBHOOKS.md](./WEBHOOKS.md)).

## Asset URLs, private assets and signed URLs (AST-05)

### Public assets (the default)

The API gives each public asset a **stable URL**:

```
{CONVEX_SITE_URL}/assets/{assetId}/{fileName}
```

It answers with a redirect to the current file, `Cache-Control: public, max-age=300` and `Surrogate-Key: a:{assetId}`. Because the URL doesn't depend on the stored file, it survives replacements.

Files that browsers might run as a page (HTML, SVG, XML and every type that isn't an image, PDF, audio or video) arrive as a download. An SVG in an `<img>` still shows. From Convex storage, the route streams these files itself instead of redirecting. In a bucket, they're stored with `Content-Disposition: attachment`, so they download from any address of the bucket.

The Studio adds `?v=` and the start of the file's hash to the URL of such a file, so it shows a replacement at once.

### Private assets

Set **Visibility** in an asset's details. A change needs the _Publish_ permission (`content:publish`), and once entries outside DRAFT use the asset, the right to publish each of them there, as for [replacing its file](#replacing-a-file). A role with content rules or limited fields can only narrow the visibility: from public to private until published to private. The Studio offers the visibilities you may set.

| Visibility              | Who gets the file                                                                                                                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public                  | Anyone with the stable URL.                                                                                                                                            |
| Private                 | Only expiring signed URLs, given to API tokens and Studio members. Tokenless (public) reads never see the asset.                                                       |
| Private until published | Private while only drafts use it, and public once an entry in any stage other than DRAFT uses it. This keeps launch images out of sight until the launch is published. |

**Making a public asset private gives its files a new address.** The stable URL stops working at once. Its files, replaced ones included, are then copied to a new place in the background and the old ones deleted, so a storage or bucket address someone kept stops working too. Until the copy is done, usually within seconds, the old address still answers. A failed copy is tried again four times over about an hour, and [Settings → Monitoring → Health](./OBSERVABILITY.md#health) lists assets still waiting after 15 minutes. To try again by hand, [move the asset](#moving-files-between-storages) with `assetIds`. Copies that browsers or CDNs already saved aren't affected, and a cloned environment or project where the asset is still public keeps the file at the old address. Only a public asset may: clones that use the same file without being public get one of their own too.

Assets made private with a version that didn't move files are moved once by `maintenance:upgrade`; until then the health page says so.

While a "private until published" asset is live, its stable URL streams the file from Convex storage, so its storage address isn't given out and nothing keeps working after the entry is unpublished, transforms included.

How private assets appear in the APIs:

- **Tokenless reads** (public access): GraphQL asset fields resolve to `null`, and REST `populate` gives `null`. The `asset`/`assets` queries don't exist without a token. REST without `populate` still returns the asset's id, but never its file or details.
- **Token reads**: `url` is a signed URL, and `private` is `true`.

A signed URL looks like this:

```
{CONVEX_SITE_URL}/assets/signed/{assetId}/{fileName}?exp={unix seconds}&sig={signature}
```

- The signature is HMAC-SHA256 over the asset id, the expiry and the transform. A changed id, expiry or transform fails with `403`.
- The key is the deployment variable `ZELTO_ASSET_URL_SECRET` (at least 32 characters). Without it, a random key is generated and stored the first time an asset is made private.
- URLs stay valid for 15 minutes, rounded up to the minute. `ZELTO_ASSET_URL_TTL_SECONDS` changes this, from 60 seconds to 7 days.
- The route streams the file with `Cache-Control: private, no-store`. Convex storage has no expiring URLs, so a private file is never redirected to its permanent storage URL. It takes files up to the 100 MB Convex storage keeps, and `Range` requests, so players can seek.
- The stable URL of a private asset answers `404`.
- In the Studio, **Copy signed link** creates a fresh link and tells you when it stops working. `assets.createSignedUrl` does the same for any member.

**Image transforms.** For a private image, `url(transform: …)` is also a signed `/assets/signed/…` URL, carrying the transform in its `t` parameter. When it's opened, the route checks the signature, fetches the image from imgproxy and streams it with the same headers as other private files. imgproxy reads the original through a signed URL that lives two minutes and never leaves the server. When imgproxy fails or takes over 30 seconds, the link answers `502`.

Two optional variables help when the two reach each other under other names: `IMGPROXY_INTERNAL_URL` is where the deployment reaches imgproxy (`IMGPROXY_URL` without it), and `IMGPROXY_SITE_SOURCE_URL` is the origin where imgproxy reaches the deployment's HTTP actions. imgproxy uses the second one for the originals of private and "private until published" images.

**Caches.** Every signed URL contains `/assets/signed/`, and no public URL does. The content API uses `containsSignedAssetUrl` (lib/assetUrls.ts) to send responses that embed one as private instead of publicly cacheable.

The management export (`zelto export`) hands out the same URLs: stable ones, and signed ones for private assets. It never uses raw storage URLs. A bundle says which assets aren't public, and importing it keeps them that way ([IMPORT-EXPORT.md](./IMPORT-EXPORT.md)).

## Storage: Convex or R2 (AST-01)

Asset files live in Convex file storage, or in a Cloudflare R2 bucket (or any S3-compatible bucket: AWS S3, MinIO, RustFS, Backblaze B2). The deployment chooses with environment variables (setup: [SELF-HOSTING.md](./SELF-HOSTING.md#asset-storage-r2)). Each file remembers where it is, so both kinds are served side by side. Settings → Assets shows where files go and the limits.

- **Uploads.** With R2, the Studio sends files straight to the bucket through presigned URLs; the deployment never carries the bytes. Files over the multipart threshold (64 MB by default) go in parts (16 MB by default), four at a time. If an upload is interrupted, choosing the same file again continues with the parts the bucket is missing. When the last part is in, the server lists the parts itself, checks the size, and computes the file's SHA-256 by reading it from the bucket (the uploader's word isn't taken). Unfinished uploads are removed after a day, and whatever is sent to the URL of a finished one again is removed ten minutes after it was finished.
- **Limits.** Convex storage takes files up to 100 MB. R2 takes up to 5 GB (`ZELTO_ASSET_MAX_BYTES`). Imports from a URL are held in memory, so they stay at 100 MB.
- **Serving.** A public asset's stable URL redirects to the bucket: to `R2_PUBLIC_URL` (a custom domain on the bucket, cached by Cloudflare) when set, else to a presigned URL that lives an hour. Presigned URLs are signed as of the start of a 10-minute window, so the Studio doesn't reload images on every change. A signed (private) URL redirects to a presigned URL instead of streaming the file through the deployment; it lives five minutes, or as long as the signed URL has left when that's less. Files that must arrive as a download always use presigned URLs, because `R2_PUBLIC_URL` can't say so.
- **Private files.** With `R2_PUBLIC_URL`, everything in the main bucket has a public address, so files of assets that aren't public go to a second bucket, `R2_PRIVATE_BUCKET`, under keys starting with `private/`. A file moves there when its asset stops being public, and back when it's made public again. "Private until published" files stay there while they're live, and are served through presigned URLs. Without a second bucket, an asset whose file is or would be in R2 can't be made private, and a private asset takes no new file there. Without `R2_PUBLIC_URL` the main bucket holds everything, unless you set `R2_PRIVATE_BUCKET`.
- **Replacing, deleting, clones.** Files are never changed in place: a replacement, a copy without a location or a moved file is a new object. Cloned environments and projects point at the same objects; a file is deleted only when no asset in any project and no [theme](./THEMING.md) uses it. An upload becomes one asset: committing the same upload again returns that asset, and an upload that something else already uses is refused.
- **Imports and other paths.** Bundle imports and the `assets.generateUploadUrl` + `assets.create` path upload to Convex storage; on an R2 deployment the file then moves to R2 in the background.

### Moving files between storages

Instance owners and admins move every asset file to the deployment's storage in Settings → Assets → Move files, or from a terminal:

```sh
# every asset
npx convex run assetMigration:start '{"to":"r2"}'
# some assets
npx convex run assetMigration:start '{"to":"r2","assetIds":["…"]}'
# one project, back to Convex
npx convex run assetMigration:start '{"to":"convex","projectId":"…"}'
npx convex run assetMigration:status
npx convex run assetMigration:stop '{"migrationId":"…"}'
npx convex run assetMigration:resume '{"migrationId":"…"}'
```

A move to `r2` also puts files that are in R2 already into the right bucket. After setting `R2_PRIVATE_BUCKET` on a deployment that has private assets, run the first command once to move their files out of the main bucket. The health page reports an error until that's done.

A move runs in batches (10 assets, `batchSize` up to 50) and saves its place after each, so a stopped one resumes where it was. Each file (and the files an asset replaced) is copied, the asset is pointed at the copy only if it still uses the original, and the original is deleted unless a clone still uses it. Running a move again skips files already there. Files over 100 MB can't move into Convex storage; they're listed as failed.

## Photo metadata and locations (AST-02)

Images get their EXIF read on upload: camera, lens, exposure (shutter, aperture, ISO, focal length), when the photo was taken (with the camera's UTC offset when it recorded one) and where. The asset sheet shows them under Photo; the API returns them in `exif`.

**Locations are removed by default.** Unless the project turns on Settings → Assets → Keep the location of photos, the place a photo was taken is removed from the file itself: the EXIF GPS directory is emptied and positions in XMP are blanked (GPS properties of any namespace, a drone maker's too), with the rest of the file untouched (same length, same image). The Studio removes it before uploading; the server checks every image file however it arrived (APIs, imports, MCP) and writes a copy without the location when one is still there. It recognizes a photo by its contents, so one uploaded as another type (say `application/octet-stream`) loses its location too, right after the upload. The asset then shows "Location: removed on upload". Until that check has run, an image isn't served anywhere: the asset sheet and the APIs give no URL (`url` is null, GraphQL's `url` errors), and its stable and signed URLs answer `404` with `Retry-After: 2`. It usually takes a second or two. If the check fails (the file can't be read, or its location can't be removed), the image stays unserved and the asset sheet shows why; replacing the file starts a new check. Other files, and images of projects that keep locations, are served at once. If a location can't be removed (metadata beyond the first 16 MB), the asset says so.

JPEG, PNG, WebP, HEIC/AVIF and TIFF are read. The location is found in their EXIF and XMP metadata wherever it sits in the file, also after the image data, in further images of a multi-picture JPEG and in the video of a motion photo. An XMP text that a PNG keeps compressed is blanked whole, and so are the texts in which ImageMagick keeps EXIF, XMP and single GPS values. Metadata that can't be looked through (over 8 MB, broken, or stored in a way the parser doesn't read) counts as unchecked: the file isn't served, and the asset sheet says why. The parser is Zelto's own (`@zelto/core` `readExif`, `removeGps`), so nothing extra runs on the server.

**Checking earlier uploads again.** New versions can find locations in more places. To check the files that are already in the library, replaced ones included, run:

```sh
# every project that removes locations
npx convex run assets:recheckLocations
# one project
npx convex run assets:recheckLocations '{"projectId":"…"}'
```

It reads every image, one asset every two seconds, so it takes a while and uses bandwidth on a large library. Files stay served meanwhile; one with a location is swapped for a copy without it. A file that can't be read or checked is left as it is and logged as `recheckLocations: asset <id> … left as it is` with the reason. Running it again does no harm. Each batch logs its `cursor`: to continue a stopped run, pass the last one, as in `'{"cursor":"…"}'`.

**Previews: LQIP, not blurhash.** Each image keeps a tiny blurred WebP (`lqip`, under 4 KB) and its dominant color, made in the Studio. A blurhash would need a decoder in every frontend to show what a data URL already shows in an `<img>`, so Zelto keeps the LQIP.

## Image transform limits (AST-03)

Decoding a huge original costs the image server memory and time for every size asked of it, so transforms take originals up to a size: 50 megapixels and 50 MB by default (`ZELTO_TRANSFORM_MAX_MEGAPIXELS`, `ZELTO_TRANSFORM_MAX_BYTES`; 0 turns one off). An image whose width and height couldn't be read from its file counts as over the megapixel limit (unless it's 0), since its byte size says nothing about how many pixels it decodes to. For a larger original:

- by default (`ZELTO_TRANSFORM_OVERSIZE=original`), `url(transform: …)` gives the original as it is; signed transform URLs serve the original with an `X-Zelto-Transform: original; …` header saying why;
- with `ZELTO_TRANSFORM_OVERSIZE=refuse`, GraphQL fails with `TRANSFORM_SOURCE_TOO_LARGE` and signed transform URLs answer `422`.

The asset sheet notes when an image is over the limits. For public R2 files, imgproxy fetches originals from `R2_PUBLIC_URL`, or the bucket itself with `IMGPROXY_USE_S3=true` (set on Zelto and imgproxy, which needs its own S3 settings), or else through the stable URL. It always reads live "private until published" images through the stable URL.

## AI features (AST-06)

All AI features use the deployment's model (see AI Assist). Nothing they produce is saved until you accept it.

- **Alt text**: **Suggest alt text** in an asset's details. This feature already existed.
- **Tags**:
  - **Suggest tags** in an asset's details looks at the image and offers tags, preferring the library's existing ones. Click a tag to add it, or **Add all**.
  - In bulk, **Suggest tags** looks at each ticked image in turn and shows the suggestions per asset. Untick what doesn't fit, then **Apply tags**.
  - These suggestions work on JPEG, PNG, GIF and WebP images up to 5 MB. The brand kit applies.
- **Focal point (smart crop)**:
  - **On upload**, the Studio computes a suggested focal point from a 64-pixel-wide copy of the image. Each pixel scores its local contrast plus how far its color is from the image's average. The point is the center of the top 5% of scores, weighted by score squared.
  - Flat images get no point.
  - A suggested point is drawn dashed and marked as suggested. It is only ever set when there is no focal point you chose. Clicking the image sets your own, and from then on replacing the file keeps it.
  - Files added by URL import or the management API don't get a computed point.
  - **Suggest focal point** asks the vision model for the main subject's center and sets it.

## API summary

- **GraphQL `Asset`**:
  - new fields `folder` (path such as `Marketing/Banners`, or null), `tags` and `private`;
  - `url` follows the rules above;
  - `assets(where: { folder: "Marketing/Banners", tags_contains_some: ["hero"] })` filters the library. Use `folder: ""` for the root.
- **REST `populate`**: assets gain `folder`, `tags` and `private`.
- **Studio functions**:
  - `assets.list` takes `folderId` (or `"root"`), `tags`, `from` and `to`;
  - `assets.update` takes `folderId`, `tags` and `visibility`;
  - also `assets.moveMany`, `tagMany`, `removeMany`, `replaceFile` and `createSignedUrl`;
  - `assetFolders.*`, `assetTags.*`, `assetSearches.*`, `assetUsages.usage`, `assetAi.suggestTags` and `assetAi.suggestFocalPoint`.
