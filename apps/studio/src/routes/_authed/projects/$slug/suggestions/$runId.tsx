import { useQuery } from "@tanstack/solid-query";
import { createFileRoute, Link } from "@tanstack/solid-router";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  createConfirm,
} from "@ui-sdk/solid/alert-dialog";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "@ui-sdk/solid/menu";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import {
  Button,
  Card,
  EmptyState,
  Icon,
  ListSkeleton,
  Page,
  PageHeader,
  PageHeaderSkeleton,
  RelativeTime,
  Skeleton,
} from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Show } from "solid-js";
import { SuggestionReview } from "~/components/agents/SuggestionReview";
import {
  type AgentRun,
  formatTokens,
  RunStatusBadge,
  TRIGGER_LABELS,
} from "~/components/agents/shared";
import { t } from "~/i18n";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";

export const Route = createFileRoute("/_authed/projects/$slug/suggestions/$runId")({
  ssr: false,
  component: RunPage,
});

const TAB_CLASS =
  "-mb-px inline-flex items-center gap-1.5 border-0 border-b-2 border-transparent bg-transparent px-0.5 pb-2.5 text-[0.8125rem] font-medium text-muted transition-colors hover:text-ink aria-selected:border-brand aria-selected:text-ink";

/** One agent run: its progress, cost and errors, and the review of its suggestions. */
function RunPage() {
  const workspace = useWorkspace();
  const params = Route.useParams();
  const run = useQuery(() =>
    convexQuery(api.agentRuns.get, { runId: params().runId as Id<"agentRuns"> }),
  );
  return (
    <Loading
      fallback={
        <Page width="default">
          <PageHeaderSkeleton eyebrow={t("common.suggestions")} description actions={1} />
          <Card>
            <div class="flex flex-col gap-4" aria-hidden="true">
              <div class="flex flex-col gap-1.5">
                <Skeleton class="my-0.5 h-3 w-24" />
                <Skeleton class="h-1.5 w-full rounded-full" />
              </div>
              <div class="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
                <For each={[0, 1, 2, 3]}>
                  {() => (
                    <div class="flex flex-col gap-1.5">
                      <Skeleton class="my-0.5 h-3 w-16" />
                      <Skeleton class="my-[3px] h-3.5 w-12" />
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Card>
          <div class="flex h-10 items-center gap-6 border-b border-line px-0.5" aria-hidden="true">
            <Skeleton class="h-3.5 w-20" />
            <Skeleton class="h-3.5 w-14" />
          </div>
          <Card flush>
            <ListSkeleton rows={2} />
          </Card>
        </Page>
      }
    >
      <Show
        when={run.data}
        fallback={
          <Page width="default">
            <Card>
              <EmptyState
                icon="search"
                title={t("suggestionRun.runNotFound")}
                description={t("suggestionRun.itMayHaveBeenDeleted")}
                action={
                  <Button
                    size="sm"
                    render={(attributes) => (
                      <Link
                        {...attributes}
                        to="/projects/$slug/suggestions"
                        params={{ slug: workspace().project.slug }}
                        search={{ env: workspace().environment.apiId }}
                      />
                    )}
                  >
                    {t("suggestionRun.allSuggestions")}
                  </Button>
                }
              />
            </Card>
          </Page>
        }
      >
        {(data) => <RunView run={data()} />}
      </Show>
    </Loading>
  );
}

function RunView(props: { run: AgentRun }) {
  const workspace = useWorkspace();
  const navigate = Route.useNavigate();
  const cancel = useConvexMutation(api.agentRuns.cancel);
  const remove = useConvexMutation(api.agentRuns.remove);
  const approveRun = useConvexMutation(api.agentSuggestions.approveRun);
  const confirmDelete = createConfirm<AgentRun>();
  const [tab, setTab] = createSignal<"pending" | "decided">("pending");
  const [busy, setBusy] = createSignal(false);
  const canDecide = () => workspace().permissions.includes("content:update");
  const active = () => props.run.status === "queued" || props.run.status === "running";
  const errorCount = () => props.run.errors.length + props.run.hiddenErrors;
  const percent = () =>
    props.run.total > 0 ? Math.round((props.run.processed / props.run.total) * 100) : 0;

  const approveAll = async () => {
    setBusy(true);
    let approved = 0;
    let failed = 0;
    let message: string | undefined;
    try {
      // The server goes through a page of suggestions per call.
      let cursor: string | null = null;
      do {
        const result: FunctionReturnType<typeof api.agentSuggestions.approveRun> = await approveRun(
          { runId: props.run._id, ...(cursor === null ? {} : { cursor }) },
        );
        approved += result.approved;
        failed += result.failed.length;
        message ??= result.failed[0]?.message;
        cursor = result.cursor;
      } while (cursor !== null);
      toast(
        t("suggestionRun.approved", {
          approved,
          value: failed > 0 ? t("suggestionRun.not", { failed }) : "",
        }),
        message ? { description: message } : undefined,
      );
    } catch (caught) {
      toast(t("suggestionRun.couldntApprove"), { description: toAppError(caught).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page width="default">
      <PageHeader
        eyebrow={t("common.suggestions")}
        title={props.run.agentName}
        description={t("suggestionRun.runOnStartedBy", {
          value: TRIGGER_LABELS[props.run.trigger],
          charAt: props.run.scope.charAt(0).toLowerCase(),
          scope: props.run.scope.slice(1),
          startedByName: props.run.startedByName ?? t("suggestionRun.anUnknownUser"),
        })}
        meta={<RunStatusBadge status={props.run.status} />}
        actions={
          <Show when={canDecide() && props.run.approvable > 0}>
            <Button variant="solid" disabled={busy()} onClick={() => void approveAll()}>
              <Icon name="check" />
              {t("suggestionRun.approveValid", { approvable: props.run.approvable })}
            </Button>
          </Show>
        }
        trailing={
          <Show when={canDecide()}>
            <Menu>
              <MenuTrigger
                data-variant="ghost"
                data-icon-only=""
                aria-label={t("suggestionRun.runActions")}
                title={t("suggestionRun.runActions")}
              >
                <Icon name="ellipsis" />
              </MenuTrigger>
              <MenuContent align="end" class="min-w-44">
                <Show
                  when={active()}
                  fallback={
                    <MenuItem
                      class="text-red-600 dark:text-red-400"
                      data-agent-confirm={t("suggestionRun.deletesThisRunAndItsSuggestions")}
                      onSelect={() =>
                        void confirmDelete(props.run).then(async (confirmed) => {
                          if (!confirmed) return;
                          try {
                            await remove({ runId: props.run._id });
                            toast(t("suggestionRun.runDeleted"));
                            void navigate({
                              to: "/projects/$slug/suggestions",
                              params: { slug: workspace().project.slug },
                              search: { env: workspace().environment.apiId },
                            });
                          } catch (caught) {
                            toast(t("suggestionRun.couldntDeleteTheRun"), {
                              description: toAppError(caught).message,
                            });
                          }
                        })
                      }
                    >
                      <MenuItemIcon>
                        <Icon name="trash" />
                      </MenuItemIcon>
                      {t("suggestionRun.deleteRun")}
                    </MenuItem>
                  }
                >
                  <MenuItem
                    onSelect={() =>
                      void cancel({ runId: props.run._id }).catch((caught: unknown) =>
                        toast(t("suggestionRun.couldntCancel"), {
                          description: toAppError(caught).message,
                        }),
                      )
                    }
                  >
                    <MenuItemIcon>
                      <Icon name="x" />
                    </MenuItemIcon>
                    {t("suggestionRun.cancelRun")}
                  </MenuItem>
                </Show>
              </MenuContent>
            </Menu>
          </Show>
        }
      />
      <Card>
        <dl class="m-0 grid grid-cols-2 gap-x-6 gap-y-4 text-[0.8125rem] sm:grid-cols-4">
          <div class="col-span-2 flex flex-col gap-1.5 sm:col-span-4">
            <dt class="flex items-center justify-between text-xs text-muted">
              <span>{t("suggestionRun.progress")}</span>
              <span class="tabular-nums">
                {t("suggestionRun.of", { processed: props.run.processed, total: props.run.total })}
              </span>
            </dt>
            <dd class="m-0">
              <div
                role="progressbar"
                aria-label={t("suggestionRun.entriesProcessed")}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent()}
                class="h-1.5 overflow-hidden rounded-full bg-slate-200/70 dark:bg-white/10"
              >
                <div
                  class={`h-full rounded-full transition-all ${props.run.status === "failed" ? "bg-red-500" : "bg-brand"}`}
                  style={{ width: `${percent()}%` }}
                />
              </div>
            </dd>
          </div>
          <div class="flex flex-col gap-0.5">
            <dt class="text-xs text-muted">{t("common.suggestions")}</dt>
            <dd class="m-0 font-medium tabular-nums">{props.run.suggestions}</dd>
          </div>
          <div class="flex flex-col gap-0.5">
            <dt class="text-xs text-muted">{t("suggestionRun.findings")}</dt>
            <dd class="m-0 font-medium tabular-nums">{props.run.findings}</dd>
          </div>
          <div class="flex flex-col gap-0.5">
            <dt class="text-xs text-muted">{t("suggestionRun.cost")}</dt>
            <dd
              class="m-0 flex flex-col tabular-nums"
              title={t("suggestionRun.tokensInAndOutMeteredAgainst")}
            >
              <Show
                when={props.run.usage.calls > 0}
                fallback={<span class="text-muted">{t("suggestionRun.noAiCalls")}</span>}
              >
                <span>
                  {t("suggestionRun.inOut", {
                    tokens: formatTokens(props.run.usage.inputTokens),
                    tokens2: formatTokens(props.run.usage.outputTokens),
                  })}
                </span>
                <span class="text-xs text-muted">
                  {t("suggestionRun.ai", { calls: props.run.usage.calls })}
                </span>
              </Show>
            </dd>
          </div>
          <div class="flex flex-col gap-0.5">
            <dt class="text-xs text-muted">
              {props.run.finishedAt ? t("suggestionRun.finished") : t("common.started")}
            </dt>
            <dd class="m-0">
              <RelativeTime time={props.run.finishedAt ?? props.run._creationTime} />
            </dd>
          </div>
        </dl>
        <Show when={props.run.error}>
          <p
            role="alert"
            class="mt-4 mb-0 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[0.8125rem] text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
          >
            {t("suggestionRun.stopped", { error: props.run.error })}
          </p>
        </Show>
      </Card>
      <Show when={errorCount() > 0}>
        <Card
          title={t("suggestionRun.errors")}
          description={t("suggestionRun.couldntBeProcessed", { count: errorCount() })}
        >
          <ul class="m-0 flex list-none flex-col gap-1.5 p-0 text-[0.8125rem]">
            <For each={props.run.errors}>
              {(error) => (
                <li class="flex items-start gap-2">
                  <Icon name="x" class="mt-0.5 size-3.5 shrink-0 text-red-500" />
                  <span class="min-w-0 break-words">{error.message}</span>
                </li>
              )}
            </For>
            <Show when={props.run.hiddenErrors > 0}>
              <li class="text-muted">
                {t("suggestionRun.onEntriesYouCantRead", { count: props.run.hiddenErrors })}
              </li>
            </Show>
          </ul>
        </Card>
      </Show>
      <Tabs<"pending" | "decided"> value={tab()} onValueChange={(value) => value && setTab(value)}>
        <TabsList aria-label={t("common.suggestions")} class="flex gap-5 border-b border-line">
          <TabsTab value="pending" class={TAB_CLASS}>
            {t("suggestionRun.toReview")}
            <Show when={props.run.pending > 0}>
              <span class="rounded-md bg-brand-soft px-1.5 text-xs text-brand tabular-nums">
                {props.run.pending}
              </span>
            </Show>
          </TabsTab>
          <TabsTab value="decided" class={TAB_CLASS}>
            {t("suggestionRun.decided")}
          </TabsTab>
        </TabsList>
        <TabsPanel value="pending" class="pt-5">
          <RunSuggestions
            runId={props.run._id}
            status="pending"
            active={active()}
            found={props.run.suggestions + props.run.findings}
          />
        </TabsPanel>
        <TabsPanel value="decided" class="pt-5">
          <Show when={tab() === "decided"}>
            <RunSuggestions
              runId={props.run._id}
              status="decided"
              active={false}
              found={props.run.suggestions + props.run.findings}
            />
          </Show>
        </TabsPanel>
      </Tabs>
      <AlertDialog controller={confirmDelete.controller}>
        <AlertDialogBackdrop />
        <AlertDialogContent<AgentRun>>
          {(state) => (
            <div class="flex flex-col gap-4">
              <AlertDialogTitle class="text-lg font-semibold">
                {t("suggestionRun.deleteThisRun", { agentName: state.payload?.agentName })}
              </AlertDialogTitle>
              <AlertDialogDescription class="text-sm text-muted">
                {t("suggestionRun.itsSuggestionsGoDecidedOrNot")}
              </AlertDialogDescription>
              <div class="flex justify-end gap-2">
                <AlertDialogClose>{t("common.cancel")}</AlertDialogClose>
                <AlertDialogClose data-variant="destructive" value="confirm">
                  {t("suggestionRun.deleteRun")}
                </AlertDialogClose>
              </div>
            </div>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </Page>
  );
}

function RunSuggestions(props: {
  runId: Id<"agentRuns">;
  status: "pending" | "decided";
  active: boolean;
  /** How many suggestions and findings the run made. */
  found: number;
}) {
  const suggestions = useQuery(() =>
    convexQuery(api.agentSuggestions.forRun, { runId: props.runId, status: props.status }),
  );
  return (
    <Loading fallback={<Skeleton class="h-40" />}>
      <Show
        when={suggestions.data.items.length > 0}
        fallback={
          <Card>
            <EmptyState
              icon={props.status === "pending" ? "inbox" : "history"}
              title={
                props.status === "pending"
                  ? props.active
                    ? t("suggestionRun.waitingForTheAgent")
                    : props.found === 0
                      ? t("suggestionRun.nothingToSuggest")
                      : t("suggestionRun.nothingLeftToReview")
                  : t("suggestionRun.noDecisionsYet")
              }
              description={
                props.status === "pending"
                  ? props.active
                    ? t("suggestionRun.suggestionsAppearHereAsEachBatch")
                    : props.found === 0
                      ? t("suggestionRun.theAgentWentThroughItsEntries")
                      : t("suggestionRun.everySuggestionOfThisRunHas")
                  : t("suggestionRun.approvedAndRejectedSuggestionsAreListed")
              }
            />
          </Card>
        }
      >
        <SuggestionReview suggestions={suggestions.data.items} showEntry />
        <Show when={suggestions.data.more}>
          <p class="m-0 text-xs text-muted">
            {t("suggestionRun.showingTheFirstDecideTheseTo", {
              count: suggestions.data.items.length,
            })}
          </p>
        </Show>
      </Show>
    </Loading>
  );
}
