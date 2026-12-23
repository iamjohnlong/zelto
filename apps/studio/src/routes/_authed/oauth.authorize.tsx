import type { JSX } from "@solidjs/web";
import { useQuery } from "@tanstack/solid-query";
import { createFileRoute } from "@tanstack/solid-router";
import { Field, FieldLabel } from "@ui-sdk/solid/field";
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/solid/radio";
import { convexQuery, useConvexAction, useConvexMutation } from "@zelto/convex-solid";
import { Badge, Button, Icon, SelectField, Skeleton } from "@zelto/ui";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Loading,
  Match,
  Show,
  Switch,
} from "solid-js";
import { z } from "zod";
import { BrandLogo } from "~/components/branding/BrandLogo";
import { ZeltoMark } from "~/components/branding/ZeltoMark";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { DEFAULT_PRODUCT_NAME, productName } from "~/lib/branding";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { returnAddress } from "~/lib/returnAddress";

/**
 * The MCP OAuth consent page (AI-04, docs/MCP.md): the deployment's `/oauth/authorize` sends
 * people here with the client's authorization request. They sign in (the `_authed` guard), pick
 * a project, environment and access level, and approve; the client then gets an API token with
 * that level of their permissions, listed under Settings → API tokens.
 */

// Invalid values read as absent, so the page explains what's missing instead of an error page.
const searchSchema = z.object({
  response_type: z.string().optional().catch(undefined),
  client_id: z.string().optional().catch(undefined),
  redirect_uri: z.string().optional().catch(undefined),
  code_challenge: z.string().optional().catch(undefined),
  code_challenge_method: z.string().optional().catch(undefined),
  state: z.string().optional().catch(undefined),
  scope: z.string().optional().catch(undefined),
  resource: z.string().optional().catch(undefined),
});

export const Route = createFileRoute("/_authed/oauth/authorize")({
  ssr: false,
  validateSearch: searchSchema,
  component: ConsentPage,
});

/** The access levels, broadest last (lib/oauth.ts `OAUTH_SCOPES` on the server). */
const LEVELS = [
  {
    value: "content:read",
    get label() {
      return t("common.readContent");
    },
    get description() {
      return t("oauthAuthorize.readTheSchemaEntriesAssetsAnd");
    },
  },
  {
    value: "content:write",
    get label() {
      return t("common.editContent");
    },
    get description() {
      return t("oauthAuthorize.alsoCreateChangePublishAndDelete");
    },
  },
  {
    value: "schema:write",
    get label() {
      return t("common.manageSchema");
    },
    get description() {
      return t("oauthAuthorize.alsoProposeSchemaChangesWhichA");
    },
  },
] as const;
type Level = (typeof LEVELS)[number]["value"];

function ConsentPage() {
  const search = Route.useSearch();
  const describe = useConvexAction(api.oauth.describeClient);
  const [client, setClient] = createSignal<{
    clientName: string;
    clientUri: string | null;
    verifiedDomain: string | null;
    redirectUri: string;
  } | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  createEffect(
    () => [search().client_id, search().redirect_uri, search().response_type] as const,
    ([clientId, redirectUri, responseType]) => {
      if (!clientId || !redirectUri) {
        setProblem(t("oauthAuthorize.thisLinkIsMissingTheApps"));
        return;
      }
      if (responseType !== "code") {
        setProblem(t("oauthAuthorize.theAppAskedForAnUnsupported"));
        return;
      }
      describe({ clientId, redirectUri }).then(
        (described) => setClient(described),
        (error) => setProblem(toAppError(error).message),
      );
    },
  );

  return (
    <main class="flex min-h-dvh items-start justify-center bg-canvas px-4 pt-[10vh] pb-12 text-ink">
      <div class="flex w-full max-w-md flex-col gap-6">
        <div class="flex items-center justify-center gap-2.5">
          <BrandLogo class="size-8">
            <Show
              when={productName() === DEFAULT_PRODUCT_NAME}
              fallback={
                <span class="flex size-8 items-center justify-center rounded-lg bg-brand text-white">
                  <Icon name="layers" class="size-4" />
                </span>
              }
            >
              <ZeltoMark class="size-8" />
            </Show>
          </BrandLogo>
          <span class="text-[0.9375rem] font-semibold tracking-tight">
            {t("oauthAuthorize.studio", { productName: productName() })}
          </span>
        </div>
        <section
          aria-labelledby="consent-title"
          class="flex flex-col gap-6 rounded-2xl border border-line bg-surface p-6 shadow-sm sm:p-8"
        >
          <Switch
            fallback={
              <div role="status" class="flex flex-col gap-3">
                <span class="sr-only">{t("oauthAuthorize.loadingTheRequest")}</span>
                <Skeleton class="h-6 w-56" />
                <Skeleton class="h-4 w-72" />
                <Skeleton class="h-24 w-full" />
              </div>
            }
          >
            <Match when={problem()}>
              {(message) => (
                <div class="flex flex-col items-center gap-3 text-center">
                  <span class="flex size-12 items-center justify-center rounded-xl border border-line bg-canvas text-muted">
                    <Icon name="shield" class="size-5" />
                  </span>
                  <h1 id="consent-title" class="text-lg font-semibold">
                    {t("oauthAuthorize.cantConnectThisApp")}
                  </h1>
                  <p class="text-sm text-muted">{message()}</p>
                </div>
              )}
            </Match>
            <Match when={client()}>
              {(described) => (
                <Loading fallback={<Skeleton class="h-48 w-full" />}>
                  <ConsentForm client={described()} />
                </Loading>
              )}
            </Match>
          </Switch>
        </section>
        <p class="text-center text-xs text-muted">
          {t("oauthAuthorize.youCanDisconnectItAnyTime")}
        </p>
      </div>
    </main>
  );
}

/** Where the access goes once it's allowed: the address the app asked to return to. */
function ReturnsTo(props: { redirectUri: string }) {
  const address = () => returnAddress(props.redirectUri);
  const strong = (children: JSX.Element) => (
    <strong class="font-semibold wrap-anywhere">{children}</strong>
  );
  const website = () => {
    const target = address();
    return target.kind === "website" ? target.host : null;
  };
  const scheme = () => {
    const target = address();
    return target.kind === "scheme" ? target.scheme : null;
  };
  return (
    <Switch
      fallback={<Trans message="oauthAuthorize.accessGoesToThisComputer" tags={{ strong }} />}
    >
      <Match when={website()}>
        {(host) => (
          <Trans
            message="oauthAuthorize.accessGoesTo"
            values={{ host: host() }}
            tags={{ strong }}
          />
        )}
      </Match>
      <Match when={scheme()}>
        {(value) => (
          <Trans
            message="oauthAuthorize.accessGoesToTheAppThatOpens"
            values={{ scheme: value() }}
            tags={{ strong }}
          />
        )}
      </Match>
    </Switch>
  );
}

function ConsentForm(props: {
  client: {
    clientName: string;
    clientUri: string | null;
    verifiedDomain: string | null;
    redirectUri: string;
  };
}) {
  const search = Route.useSearch();
  const options = useQuery(() => convexQuery(api.oauth.consentOptions, {}));
  const approve = useConvexMutation(api.oauth.approve);
  const deny = useConvexMutation(api.oauth.deny);
  const [projectId, setProjectId] = createSignal<string | null>(null);
  const [environmentId, setEnvironmentId] = createSignal<string | null>(null);
  const [level, setLevel] = createSignal<Level | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const project = createMemo(() => {
    const chosen = projectId() ?? options.data[0]?.projectId ?? null;
    return options.data.find((option) => option.projectId === chosen) ?? null;
  });
  const environment = () => {
    const environments = project()?.environments ?? [];
    return (
      environments.find((candidate) => candidate._id === environmentId()) ??
      environments.find((candidate) => candidate.apiId === "main") ??
      environments[0] ??
      null
    );
  };
  /** The level the app asked for, as far as the person can give it. */
  const asked = () => {
    const scopes = (search().scope ?? "").split(/\s+/);
    const allowed = project()?.levels ?? [];
    return (
      [...LEVELS]
        .reverse()
        .find((option) => scopes.includes(option.value) && allowed.includes(option.value))?.value ??
      allowed[0] ??
      null
    );
  };
  const chosenLevel = () =>
    level() && project()?.levels.includes(level() as Level) ? level() : asked();

  const leave = (url: string) => {
    window.location.assign(url);
  };
  const base = () => ({
    clientId: search().client_id ?? "",
    redirectUri: search().redirect_uri ?? "",
    ...(search().state !== undefined ? { state: search().state } : {}),
  });

  const onApprove = async () => {
    const target = environment();
    const scope = chosenLevel();
    if (!target || !scope) return;
    setBusy(true);
    setError(null);
    try {
      leave(
        await approve({
          ...base(),
          environmentId: target._id as Id<"environments">,
          scope,
          codeChallenge: search().code_challenge ?? "",
          codeChallengeMethod: search().code_challenge_method ?? "",
          ...(search().resource ? { resource: search().resource } : {}),
        }),
      );
    } catch (cause) {
      setError(toAppError(cause).message);
      setBusy(false);
    }
  };
  const onDeny = async () => {
    setBusy(true);
    try {
      leave(await deny(base()));
    } catch (cause) {
      setError(toAppError(cause).message);
      setBusy(false);
    }
  };

  return (
    <div class="flex flex-col gap-6">
      <div class="flex flex-col gap-2">
        <h1 id="consent-title" class="text-xl font-semibold tracking-tight text-balance">
          {t("oauthAuthorize.connectToZelto", { clientName: props.client.clientName })}
        </h1>
        <p class="flex flex-wrap items-center gap-1.5 text-sm text-muted">
          <Show
            when={props.client.verifiedDomain}
            fallback={
              <Trans
                message="oauthAuthorize.unverifiedTheAppNamedItselfOnly"
                tags={{ badge: (children) => <Badge tone="warning">{children}</Badge> }}
              />
            }
          >
            {(domain) => (
              <>
                <Trans
                  message="oauthAuthorize.anAiAppWantsToWork"
                  values={{ domain: domain() }}
                  tags={{ badge: (children) => <Badge tone="success">{children}</Badge> }}
                />
              </>
            )}
          </Show>
        </p>
        <p class="text-sm">
          <ReturnsTo redirectUri={props.client.redirectUri} />
        </p>
      </div>
      <Show
        when={options.data.length > 0}
        fallback={<p class="text-sm text-muted">{t("oauthAuthorize.youArentInAnyProjectYet")}</p>}
      >
        <div class="flex flex-col gap-4">
          <SelectField
            label={t("common.project")}
            options={options.data.map((option) => ({
              value: option.projectId,
              label: option.name,
            }))}
            value={project()?.projectId ?? null}
            onValueChange={(value) => {
              setProjectId(value);
              setEnvironmentId(null);
            }}
          />
          <Show when={(project()?.environments.length ?? 0) > 1}>
            <SelectField
              label={t("common.environment")}
              options={(project()?.environments ?? []).map((candidate) => ({
                value: candidate._id,
                label: candidate.displayName,
              }))}
              value={environment()?._id ?? null}
              onValueChange={setEnvironmentId}
            />
          </Show>
          <Field>
            <FieldLabel class="text-[0.8125rem] font-medium">{t("common.access")}</FieldLabel>
            <RadioGroup
              value={chosenLevel()}
              onValueChange={(value) => setLevel(value as Level)}
              class="mt-1.5 flex flex-col gap-2"
            >
              <For each={LEVELS.filter((option) => project()?.levels.includes(option.value))}>
                {(option) => (
                  // biome-ignore lint/a11y/noLabelWithoutControl: the ui-sdk Radio inside is the control
                  <label class="flex cursor-pointer items-start gap-3 rounded-lg border border-line px-3 py-2.5 transition-colors hover:bg-canvas has-[[data-checked]]:border-brand has-[[data-checked]]:bg-brand-soft">
                    <Radio
                      value={option.value}
                      class="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-line bg-surface data-[checked]:border-brand"
                    >
                      <RadioIndicator class="size-2 rounded-full bg-brand" />
                    </Radio>
                    <span class="flex flex-col">
                      <span class="text-sm font-medium">{option.label}</span>
                      <span class="text-xs text-muted">{option.description}</span>
                    </span>
                  </label>
                )}
              </For>
            </RadioGroup>
          </Field>
          <p class="text-xs text-muted">{t("oauthAuthorize.theAppActsWithYourPermissions")}</p>
        </div>
      </Show>
      <Show when={error()}>
        {(message) => (
          <p role="alert" class="text-sm text-red-600 dark:text-red-400">
            {message()}
          </p>
        )}
      </Show>
      <div class="flex justify-end gap-2">
        <Button variant="ghost" disabled={busy()} onClick={() => void onDeny()}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="solid"
          disabled={busy() || !environment() || !chosenLevel()}
          onClick={() => void onApprove()}
        >
          {busy() ? t("oauthAuthorize.connecting") : t("oauthAuthorize.allowAccess")}
        </Button>
      </div>
    </div>
  );
}
