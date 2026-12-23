import { defineEnvVars } from "@sveltejs/kit/env";

/** Empty counts as unset. Reads fail with the variable's name when a required one is missing. */
const optional = (value: string | undefined) => value || undefined;

export const variables = defineEnvVars({
  ZELTO_URL: {
    schema: optional,
    description: "The deployment's HTTP actions URL (https://<deployment>.convex.site)",
  },
  ZELTO_TOKEN: {
    schema: optional,
    description: "An API token that reads published content; it stays on the server",
  },
  PUBLIC_ZELTO_LIVE_URL: {
    public: true,
    schema: optional,
    description: "For live updates: the Convex deployment URL (https://<deployment>.convex.cloud)",
  },
  PUBLIC_ZELTO_TOKEN: {
    public: true,
    schema: optional,
    description: "For live updates: a published-only token; it ships to the browser",
  },
  PUBLIC_ZELTO_STUDIO_URL: {
    public: true,
    schema: optional,
    description: "The Studio's address, which edit links in preview mode open",
  },
});
