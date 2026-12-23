# Images for a self-hosted Zelto (see docs/SELF-HOSTING.md). Build from the repository root:
#   --target app     a TanStack Start app (the Studio by default) served by docker/serve.mjs
#   --target convex  the backend's Convex CLI: deploys the functions and takes backups
ARG NODE_IMAGE=node:26.14.0-bookworm-slim

FROM ${NODE_IMAGE} AS base
RUN npm install --global pnpm@12.27.0 && npm cache clean --force
ENV CI=true
WORKDIR /repo
COPY . .

# ---- app: build one workspace app, then keep only its production dependencies ----
FROM base AS app-build
ARG APP=@zelto/studio
ARG APP_DIR=apps/studio
RUN --mount=type=cache,id=zelto-pnpm,target=/pnpm-store \
    pnpm install --frozen-lockfile --store-dir /pnpm-store --filter "${APP}..."
# Vite inlines these into the client bundle, so they are build arguments, not runtime env.
# The Studio reads VITE_CONVEX_URL / VITE_CONVEX_SITE_URL; the starter VITE_ZELTO_URL / _TOKEN
# / _STUDIO_URL.
ARG VITE_CONVEX_URL
ARG VITE_CONVEX_SITE_URL
ARG VITE_ZELTO_URL
ARG VITE_ZELTO_TOKEN
ARG VITE_ZELTO_STUDIO_URL
RUN pnpm --filter "${APP}" build
RUN --mount=type=cache,id=zelto-pnpm,target=/pnpm-store \
    pnpm --filter "${APP}" deploy --prod --legacy --store-dir /pnpm-store /out \
    && rm -rf /out/dist && cp -r "${APP_DIR}/dist" /out/dist

FROM ${NODE_IMAGE} AS app
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=app-build /out ./
COPY docker/serve.mjs /serve.mjs
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --start-period=10s \
    CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "/serve.mjs", "/app"]

# ---- convex: the backend sources and the Convex CLI (production dependencies are enough) ----
FROM base AS convex
RUN --mount=type=cache,id=zelto-pnpm,target=/pnpm-store \
    pnpm install --frozen-lockfile --prod --store-dir /pnpm-store --filter "@zelto/backend..."
WORKDIR /repo/packages/backend
ENTRYPOINT ["/repo/docker/convex.sh"]
CMD ["deploy"]
