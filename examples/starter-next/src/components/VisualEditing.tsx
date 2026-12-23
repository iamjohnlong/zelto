"use client";

import { enableVisualEditing } from "@zelto/visual-editing";
import { useEffect } from "react";

const studio = process.env.NEXT_PUBLIC_ZELTO_STUDIO_URL;

/**
 * Visual editing (docs/VISUAL-EDITING.md), mounted in preview mode only: the overlay outlines
 * content on hover and links it to the Studio; inside the Studio's preview, a click focuses the
 * field. Only the Studio at `NEXT_PUBLIC_ZELTO_STUDIO_URL` is linked to.
 */
export function VisualEditing() {
  useEffect(() => {
    const overlay = enableVisualEditing(studio ? { studioOrigins: [studio] } : {});
    return () => overlay.disable();
  }, []);
  return null;
}
