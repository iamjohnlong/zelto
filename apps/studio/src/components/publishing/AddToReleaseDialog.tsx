import { useQuery } from "@tanstack/solid-query";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid/dialog";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { Button, MultiSelectField, SelectField, Skeleton, TextField } from "@zelto/ui";
import { createSignal, Loading, Show } from "solid-js";
import { t } from "~/i18n";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import { EDITABLE_RELEASE, type ReleaseSummary, toastUnscheduled } from "./shared";

const NEW_RELEASE = "__new";
/** The backend takes this many entries per call. */
const CHUNK = 100;

/**
 * Adds entries to a release (or a new one) with one action: publish to, or unpublish from, a
 * stage, optionally for some locales. An entry already in the release gets the new action.
 */
export function AddToReleaseDialog(props: {
  entryIds: Id<"entries">[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded?: () => void;
}) {
  return (
    <Dialog open={props.open} onOpenChange={(open) => props.onOpenChange(open)}>
      <DialogBackdrop />
      <DialogContent class="w-full max-w-md gap-0 p-0">
        <header class="flex flex-col gap-1 px-5 pt-5 pb-4">
          <DialogTitle class="text-base font-semibold">
            {t("addToReleaseDialog.addToARelease", { count: props.entryIds.length })}
          </DialogTitle>
          <DialogDescription class="text-[0.8125rem] text-muted">
            {t("addToReleaseDialog.aReleasePublishesAndUnpublishesIts")}
          </DialogDescription>
        </header>
        <Show when={props.open}>
          <Loading fallback={<Skeleton class="mx-5 mb-5 h-40" />}>
            <AddForm {...props} />
          </Loading>
        </Show>
      </DialogContent>
    </Dialog>
  );
}

/** Loads the releases to choose from, then shows the form. */
function AddForm(props: Parameters<typeof AddToReleaseDialog>[0]) {
  const workspace = useWorkspace();
  const releases = useQuery(() =>
    convexQuery(api.releases.list, { environmentId: workspace().environment._id }),
  );
  return <Show when={releases.data}>{(data) => <AddFormBody {...props} releases={data()} />}</Show>;
}

function AddFormBody(
  props: Parameters<typeof AddToReleaseDialog>[0] & { releases: ReleaseSummary[] },
) {
  const workspace = useWorkspace();
  const create = useConvexMutation(api.releases.create);
  const addItems = useConvexMutation(api.releases.addItems);
  const editable = (): ReleaseSummary[] =>
    props.releases.filter((release) => EDITABLE_RELEASE[release.status]);
  const [releaseId, setReleaseId] = createSignal<string>(editable()[0]?._id ?? NEW_RELEASE);
  const [name, setName] = createSignal("");
  const [action, setAction] = createSignal<"publish" | "unpublish">("publish");
  const stages = () => workspace().environment.stages.filter((stage) => stage.apiId !== "DRAFT");
  const [stage, setStage] = createSignal(
    stages().some((candidate) => candidate.apiId === "PUBLISHED")
      ? "PUBLISHED"
      : (stages()[0]?.apiId ?? "PUBLISHED"),
  );
  const [locales, setLocales] = createSignal<string[]>([]);
  const [error, setError] = createSignal<string | undefined>();
  const [busy, setBusy] = createSignal(false);

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const target =
        releaseId() === NEW_RELEASE
          ? await create({ environmentId: workspace().environment._id, name: name() })
          : (releaseId() as Id<"releases">);
      let unscheduled = false;
      for (let start = 0; start < props.entryIds.length; start += CHUNK) {
        const result = await addItems({
          releaseId: target,
          entryIds: props.entryIds.slice(start, start + CHUNK),
          action: action(),
          stage: stage(),
          ...(locales().length > 0 ? { locales: locales() } : {}),
        });
        unscheduled ||= result.unscheduled;
      }
      const releaseName =
        releaseId() === NEW_RELEASE
          ? name().trim()
          : (editable().find((release) => release._id === target)?.name ??
            t("addToReleaseDialog.theRelease"));
      toast(t("addToReleaseDialog.addedTo", { releaseName }), {
        description: t("addToReleaseDialog.to", { count: props.entryIds.length, action: action() }),
      });
      if (unscheduled) toastUnscheduled(releaseName);
      props.onAdded?.();
      props.onOpenChange(false);
    } catch (caught) {
      setError(toAppError(caught).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      class="flex flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div class="flex flex-col gap-4 border-y border-line px-5 py-4">
        <SelectField
          label={t("common.release")}
          options={[
            ...editable().map((release) => ({ value: release._id, label: release.name })),
            { value: NEW_RELEASE, label: t("addToReleaseDialog.newRelease") },
          ]}
          value={releaseId()}
          onValueChange={(value) => value && setReleaseId(value)}
        />
        <Show when={releaseId() === NEW_RELEASE}>
          <TextField
            label={t("common.name")}
            placeholder={t("addToReleaseDialog.eGSpringLaunch")}
            value={name()}
            onValueChange={setName}
            required
          />
        </Show>
        <div class="grid grid-cols-2 gap-3">
          <SelectField
            label={t("common.action")}
            options={[
              { value: "publish", label: t("common.publish") },
              { value: "unpublish", label: t("common.unpublish") },
            ]}
            value={action()}
            onValueChange={(value) =>
              value && setAction(value === "unpublish" ? "unpublish" : "publish")
            }
          />
          <SelectField
            label={
              action() === "publish"
                ? t("addToReleaseDialog.toStage")
                : t("addToReleaseDialog.fromStage")
            }
            options={stages().map((candidate) => ({
              value: candidate.apiId,
              label: candidate.displayName,
            }))}
            value={stage()}
            onValueChange={(value) => value && setStage(value)}
          />
        </div>
        <Show when={workspace().environment.locales.length > 1}>
          <MultiSelectField
            label={t("common.locales")}
            description={t("addToReleaseDialog.leaveEmptyForEveryLocale")}
            placeholder={t("common.allLocales")}
            options={workspace().environment.locales.map((locale) => ({
              value: locale.code,
              label: locale.displayName,
            }))}
            value={locales()}
            onValueChange={setLocales}
          />
        </Show>
        <Show when={error()}>
          <p role="alert" class="text-[0.8125rem] text-red-600 dark:text-red-400">
            {error()}
          </p>
        </Show>
      </div>
      <footer class="flex items-center justify-end gap-2 px-5 py-3.5">
        <DialogClose>{t("common.cancel")}</DialogClose>
        <Button
          type="submit"
          variant="solid"
          disabled={busy() || (releaseId() === NEW_RELEASE && !name().trim())}
        >
          {t("addToReleaseDialog.addToRelease")}
        </Button>
      </footer>
    </form>
  );
}

/** The content list's bulk action: adds the selected entries to a release. */
export function AddToReleaseButton(props: { entryIds: Id<"entries">[]; disabled: boolean }) {
  const [open, setOpen] = createSignal(false);
  return (
    <>
      <Button variant="ghost" size="sm" disabled={props.disabled} onClick={() => setOpen(true)}>
        {t("addToReleaseDialog.addToRelease")}
      </Button>
      <AddToReleaseDialog entryIds={props.entryIds} open={open()} onOpenChange={setOpen} />
    </>
  );
}
