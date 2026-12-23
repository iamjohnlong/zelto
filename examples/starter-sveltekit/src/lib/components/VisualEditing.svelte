<script lang="ts">
/**
 * Visual editing (docs/VISUAL-EDITING.md), mounted in preview mode only: the overlay outlines
 * content on hover and links it to the Studio; inside the Studio's preview, a click focuses
 * the field. Only the Studio at `PUBLIC_ZELTO_STUDIO_URL` is linked to.
 */
import { enableVisualEditing } from "@zelto/visual-editing";
import { PUBLIC_ZELTO_STUDIO_URL } from "$app/env/public";

$effect(() => {
  const overlay = enableVisualEditing(
    PUBLIC_ZELTO_STUDIO_URL ? { studioOrigins: [PUBLIC_ZELTO_STUDIO_URL] } : {},
  );
  return () => overlay.disable();
});
</script>
