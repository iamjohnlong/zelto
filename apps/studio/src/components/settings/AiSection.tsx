import { useQuery } from "@tanstack/solid-query";
import { Link } from "@tanstack/solid-router";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import {
  Badge,
  Button,
  Card,
  Icon,
  MultiSelectField,
  NumberField,
  RelativeTime,
  SelectField,
  SwitchField,
} from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Show } from "solid-js";
import { locale, t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api } from "~/lib/convex";
import { fieldErrorsOf, toAppError } from "~/lib/errors";
import type { FormErrors } from "~/lib/form";
import { useWorkspace } from "~/lib/workspace";
import { DetailRow, FormError, Mono, RowsSkeleton, SettingsSection, ViewOnlyBadge } from "./parts";

type Settings = FunctionReturnType<typeof api.aiUsage.settings>;
type ModelOptions = FunctionReturnType<typeof api.aiModels.options>;

/** The limits form: null is "no limit". */
interface Draft {
  monthlyTokens: number | null;
  userDailyTokens: number | null;
  agentMonthlyTokens: number | null;
  userPerMinute: number | null;
}

const toDraft = (saved: Settings): Draft => ({
  monthlyTokens: saved.monthlyTokens,
  userDailyTokens: saved.userDailyTokens,
  agentMonthlyTokens: saved.agentMonthlyTokens,
  userPerMinute: saved.userPerMinute,
});

const tokens = (value: number) => new Intl.NumberFormat(locale()).format(value);

/** AI-08: the project's AI budgets and limits, this month's usage and the provider's setup. */
export function AiSection() {
  const workspace = useWorkspace();
  const settings = useQuery(() =>
    convexQuery(api.aiUsage.settings, { projectId: workspace().project._id }),
  );
  const canWrite = () => workspace().permissions.includes("settings:write");
  return (
    <SettingsSection
      id="ai"
      title={t("settings.ai")}
      description={t("aiSection.budgetsAndLimitsForThisProjects")}
      actions={
        <Show when={!canWrite()}>
          <ViewOnlyBadge permission="settings:write" />
        </Show>
      }
    >
      <Loading fallback={<RowsSkeleton rows={6} />}>
        <Show when={settings.data}>
          {(saved) => (
            <>
              <MonthCard saved={saved()} />
              <Loading fallback={<RowsSkeleton rows={4} />}>
                <ModelsCard canWrite={canWrite()} />
              </Loading>
              <ProviderCard saved={saved()} />
              <BudgetForm saved={saved()} canWrite={canWrite()} />
            </>
          )}
        </Show>
      </Loading>
    </SettingsSection>
  );
}

function MonthCard(props: { saved: Settings }) {
  const workspace = useWorkspace();
  const share = () =>
    props.saved.monthlyTokens
      ? Math.min(1, props.saved.usedThisMonth / props.saved.monthlyTokens)
      : props.saved.monthlyTokens === 0
        ? 1
        : null;
  const tone = () => {
    const value = share() ?? 0;
    return value >= 1 ? "bg-red-500" : value >= 0.8 ? "bg-amber-500" : "bg-brand";
  };
  return (
    <Card
      title={t("aiSection.thisMonth")}
      description={t("aiSection.usageAgainstTheMonthlyBudgetAcross")}
      actions={
        <Link
          to="/projects/$slug/settings"
          params={{ slug: workspace().project.slug }}
          search={(prev) => ({ ...prev, section: "usage" })}
          class="link text-[0.8125rem]"
        >
          {t("aiSection.usageByDay")}
        </Link>
      }
    >
      <div class="flex flex-col gap-3">
        <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <p class="m-0 text-sm">
            <span class="text-xl font-semibold tracking-tight tabular-nums">
              {tokens(props.saved.usedThisMonth)}
            </span>{" "}
            <span class="text-muted">
              <Show
                when={props.saved.monthlyTokens !== null}
                fallback={t("aiSection.tokensNoMonthlyBudget")}
              >
                {t("aiSection.ofTokens", { monthlyTokens: tokens(props.saved.monthlyTokens ?? 0) })}
              </Show>
            </span>
          </p>
          <span class="text-xs text-muted">
            <Trans
              message="aiSection.resets"
              values={{ relativeTime: <RelativeTime time={props.saved.monthResetsAt} /> }}
            />
          </span>
        </div>
        <Show when={share() !== null}>
          <div
            class="h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-white/10"
            role="progressbar"
            aria-label={t("aiSection.monthlyBudgetUsed")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round((share() ?? 0) * 100)}
          >
            <div
              class={`h-full rounded-full transition-[width] ${tone()}`}
              style={{ width: `${Math.round((share() ?? 0) * 100)}%` }}
            />
          </div>
        </Show>
        <p class="m-0 text-xs text-muted">
          {t("aiSection.youveUsedTokensToday", {
            usedTodayByYou: tokens(props.saved.usedTodayByYou),
          })}
          <Show when={props.saved.userDailyTokens !== null}>
            {t("aiSection.ofYourDailyAllowance", {
              userDailyTokens: tokens(props.saved.userDailyTokens ?? 0),
            })}
          </Show>
          {t("aiSection.ownersGetANotificationAt80")}
        </p>
      </div>
    </Card>
  );
}

/** The env var that sets a provider up on the Convex deployment. */
const PROVIDER_VARS: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  compatible: "ZELTO_AI_COMPATIBLE_URL",
};

const modelLabel = (model: ModelOptions["models"][number]) =>
  `${model.version ? `${model.family} ${model.version}` : model.family} · ${model.providerName}`;

/** The models in a picker's order: by provider, then family, newest version first. */
const sortedModels = (models: ModelOptions["models"]) =>
  [...models].sort(
    (a, b) =>
      a.providerName.localeCompare(b.providerName) ||
      a.family.localeCompare(b.family) ||
      b.version.localeCompare(a.version, undefined, { numeric: true }),
  );

interface ModelsDraft {
  copilot: string | null;
  assist: string | null;
  allowed: string[] | null;
}

/**
 * The providers the deployment has set up, and the project's models: the Copilot's and quick
 * tasks' defaults, and which models members may pick for a conversation (convex/aiModels.ts).
 */
function ModelsCard(props: { canWrite: boolean }) {
  const workspace = useWorkspace();
  const options = useQuery(() =>
    convexQuery(api.aiModels.options, { projectId: workspace().project._id }),
  );
  const save = useConvexMutation(api.aiModels.save);
  const refresh = useConvexMutation(api.aiModels.refresh);
  const saved = (): ModelsDraft => ({
    copilot: options.data.saved.copilot,
    assist: options.data.saved.assist,
    allowed: options.data.saved.allowed,
  });
  const [draft, setDraft] = createSignal<ModelsDraft | null>(null);
  const current = () => draft() ?? saved();
  const patch = (next: Partial<ModelsDraft>) => setDraft({ ...current(), ...next });
  const dirty = () => draft() !== null && JSON.stringify(draft()) !== JSON.stringify(saved());
  const [saving, setSaving] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const choices = () =>
    sortedModels(options.data.models).map((model) => ({
      value: model.ref,
      label: modelLabel(model),
    }));
  const withDefault = (ref: string) => [
    {
      value: "",
      label: t("aiSection.deploymentDefault", {
        model: choices().find((choice) => choice.value === ref)?.label ?? ref,
      }),
    },
    ...choices(),
  ];

  const submit = async () => {
    setError(null);
    setSaving(true);
    try {
      await save({ projectId: workspace().project._id, ...current() });
      setDraft(null);
      toast(t("aiSection.modelsSaved"));
    } catch (failure) {
      setError(toAppError(failure).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card
      title={t("aiSection.models")}
      description={t("aiSection.whichModelsAiFeaturesUseIn")}
      actions={
        <Show when={props.canWrite}>
          <Button
            size="sm"
            disabled={refreshing()}
            onClick={async () => {
              setRefreshing(true);
              try {
                await refresh({ projectId: workspace().project._id });
                toast(t("aiSection.fetchingTheModelLists"));
              } catch (failure) {
                toast(t("aiSection.couldntRefreshTheModels"), {
                  description: toAppError(failure).message,
                });
              } finally {
                setRefreshing(false);
              }
            }}
          >
            <Icon name="history" class="size-3.5" />
            {t("aiSection.refreshModels")}
          </Button>
        </Show>
      }
    >
      <div class="flex flex-col gap-5">
        <ul class="m-0 flex list-none flex-col divide-y divide-line rounded-lg border border-line p-0">
          <For each={options.data.providers}>
            {(provider) => (
              <li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-[0.8125rem]">
                <span class="min-w-28 font-medium">{provider.name}</span>
                <Show
                  when={provider.configured}
                  fallback={
                    <span class="text-xs text-muted">
                      <Trans
                        message="aiSection.setToUseIt"
                        values={{ variable: PROVIDER_VARS[provider.id] ?? "" }}
                        tags={{ code: (children) => <Mono>{children}</Mono> }}
                      />
                    </span>
                  }
                >
                  <Badge tone={provider.error ? "warning" : "success"}>
                    <Icon name={provider.error ? "triangleAlert" : "check"} class="size-3" />
                    {t("aiSection.modelCount", {
                      count: options.data.models.filter((model) => model.provider === provider.id)
                        .length,
                    })}
                  </Badge>
                  <span class="text-xs text-muted">
                    <Show
                      when={provider.fetchedAt}
                      fallback={t("aiSection.notFetchedYetRefreshToList")}
                    >
                      {(at) => (
                        <Trans
                          message="aiSection.updated"
                          values={{ relativeTime: <RelativeTime time={at()} /> }}
                        />
                      )}
                    </Show>
                  </span>
                  <Show when={provider.error}>
                    {(why) => (
                      <span class="w-full text-xs text-amber-700 dark:text-amber-300">
                        {t("aiSection.lastFetchFailed", { error: why() })}
                      </span>
                    )}
                  </Show>
                </Show>
              </li>
            )}
          </For>
        </ul>
        <div class="grid gap-4 sm:grid-cols-2">
          <SelectField
            name="copilot"
            label={t("aiSection.copilot")}
            description={t("aiSection.conversationsStartWithThisModel")}
            options={withDefault(options.data.defaults.copilot)}
            value={current().copilot ?? ""}
            onValueChange={(value) => patch({ copilot: value || null })}
            disabled={!props.canWrite}
          />
          <SelectField
            name="assist"
            label={t("aiSection.quickTasks")}
            description={t("aiSection.aiAssistAltTextTranslationTags")}
            options={withDefault(options.data.defaults.assist)}
            value={current().assist ?? ""}
            onValueChange={(value) => patch({ assist: value || null })}
            disabled={!props.canWrite}
          />
        </div>
        <SwitchField
          name="anyModel"
          label={t("aiSection.membersCanPickAnyModel")}
          description={t("aiSection.offWhenOnlySomeModelsAre")}
          checked={current().allowed === null}
          onCheckedChange={(any) =>
            patch({ allowed: any ? null : [current().copilot ?? options.data.defaults.copilot] })
          }
          disabled={!props.canWrite}
        />
        <Show when={current().allowed}>
          {(allowed) => (
            <MultiSelectField
              name="allowed"
              label={t("aiSection.modelsMembersCanPick")}
              description={t("aiSection.theDefaultsAreAlwaysAllowed")}
              options={choices()}
              value={allowed()}
              onValueChange={(value) => patch({ allowed: value })}
              disabled={!props.canWrite}
            />
          )}
        </Show>
        <FormError message={error()} />
        <Show when={props.canWrite}>
          <div class="flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={!dirty()} onClick={() => setDraft(null)}>
              {t("common.cancel")}
            </Button>
            <Button size="sm" variant="solid" disabled={!dirty() || saving()} onClick={submit}>
              {t("common.save")}
            </Button>
          </div>
        </Show>
      </div>
    </Card>
  );
}

function ProviderCard(props: { saved: Settings }) {
  return (
    <Card
      title={t("aiSection.embeddingsAndUsage")}
      description={t("aiSection.setOnTheConvexDeploymentBy")}
      flush
    >
      <dl class="m-0 divide-y divide-line">
        <DetailRow label={t("aiSection.embeddings")}>
          <Show
            when={props.saved.embeddings}
            fallback={
              <span class="text-muted">{t("aiSection.notConfiguredSemanticSearchIsOff")}</span>
            }
          >
            {(provider) => <Mono>{provider()}</Mono>}
          </Show>
        </DetailRow>
        <DetailRow label={t("aiSection.usageDetailsKept")}>
          {t("aiSection.days", { retentionDays: props.saved.retentionDays })}
        </DetailRow>
      </dl>
    </Card>
  );
}

function BudgetForm(props: { saved: Settings; canWrite: boolean }) {
  const workspace = useWorkspace();
  const save = useConvexMutation(api.aiUsage.saveBudget);
  const [draft, setDraft] = createSignal(toDraft(props.saved));
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [fieldErrors, setFieldErrors] = createSignal<FormErrors>({});
  const patch = (next: Partial<Draft>) => setDraft({ ...draft(), ...next });
  const dirty = () => JSON.stringify(draft()) !== JSON.stringify(toDraft(props.saved));

  const submit = async () => {
    setError(null);
    // Mirrors saveBudget: a negative limit would block every AI call, so it is an error, never 0.
    const invalid: FormErrors = {};
    for (const [name, value] of Object.entries(draft())) {
      if (value !== null && (!Number.isInteger(value) || value < 0)) {
        invalid[name] = t("aiSection.useAWholeNumberOf0OrMore");
      }
    }
    setFieldErrors(invalid);
    if (Object.keys(invalid).length > 0) return;
    setSaving(true);
    try {
      await save({ projectId: workspace().project._id, ...draft() });
      toast(t("aiSection.savedAiBudgets"));
    } catch (cause) {
      const appError = toAppError(cause);
      const byField = fieldErrorsOf(appError);
      setFieldErrors(byField);
      if (Object.keys(byField).length === 0) setError(appError.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      class="flex flex-col gap-5"
      aria-label={t("aiSection.aiBudgets")}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Card
        title={t("aiSection.budgetsAndLimits")}
        description={t("aiSection.leaveAFieldEmptyForNo")}
      >
        <div class="grid gap-x-6 gap-y-5 md:grid-cols-2">
          <NumberField
            label={t("aiSection.monthlyBudgetTokens")}
            description={t("aiSection.forTheWholeProjectPerCalendar")}
            disabled={!props.canWrite}
            error={fieldErrors().monthlyTokens}
            value={draft().monthlyTokens}
            onValueChange={(monthlyTokens) => patch({ monthlyTokens })}
          />
          <NumberField
            label={t("aiSection.dailyAllowancePerPersonTokens")}
            description={t("aiSection.whatEachMemberMayUsePer")}
            disabled={!props.canWrite}
            error={fieldErrors().userDailyTokens}
            value={draft().userDailyTokens}
            onValueChange={(userDailyTokens) => patch({ userDailyTokens })}
          />
          <NumberField
            label={t("aiSection.monthlyBudgetPerAgentTokens")}
            description={t("aiSection.forEachContentAgentsRunsPer")}
            disabled={!props.canWrite}
            error={fieldErrors().agentMonthlyTokens}
            value={draft().agentMonthlyTokens}
            onValueChange={(agentMonthlyTokens) => patch({ agentMonthlyTokens })}
          />
          <NumberField
            label={t("aiSection.requestsPerPersonPerMinute")}
            description={t("aiSection.emptyTheDeploymentsDefault0Turns", {
              defaultUserPerMinute: props.saved.defaultUserPerMinute,
            })}
            disabled={!props.canWrite}
            error={fieldErrors().userPerMinute}
            value={draft().userPerMinute}
            onValueChange={(userPerMinute) => patch({ userPerMinute })}
          />
        </div>
      </Card>
      <FormError message={error()} />
      <Show when={props.canWrite}>
        <div class="flex items-center justify-end gap-3">
          <Show when={dirty()}>
            <span class="text-xs text-muted">{t("common.unsavedChanges")}</span>
            <Button variant="ghost" onClick={() => setDraft(toDraft(props.saved))}>
              {t("common.discard")}
            </Button>
          </Show>
          <Button type="submit" variant="solid" disabled={saving() || !dirty()}>
            {t("aiSection.saveAiBudgets")}
          </Button>
        </div>
      </Show>
    </form>
  );
}
