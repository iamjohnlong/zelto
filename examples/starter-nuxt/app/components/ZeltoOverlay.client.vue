<script setup lang="ts">
/**
 * Visual editing (docs/VISUAL-EDITING.md), mounted in preview mode only (and only in the
 * browser): the overlay outlines content on hover and links it to the Studio; inside the
 * Studio's preview, a click focuses the field. Only the Studio at
 * `NUXT_PUBLIC_ZELTO_STUDIO_URL` is linked to.
 */
import { enableVisualEditing } from "@zelto/visual-editing";

const { zeltoStudioUrl } = useRuntimeConfig().public;
let overlay: { disable(): void } | undefined;
onMounted(() => {
  overlay = enableVisualEditing(zeltoStudioUrl ? { studioOrigins: [zeltoStudioUrl] } : {});
});
onUnmounted(() => overlay?.disable());
</script>

<template>
  <span hidden />
</template>
