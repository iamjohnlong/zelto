---
"@zelto/management": minor
---

`listReleases` and `listSchedules` leave out entries the token's role can't read; a release's new `hidden` says how many of its items those are. When the releases hold more items than one request can read, the ones still to run are filled first and a release with items missing has `truncated: true`.
