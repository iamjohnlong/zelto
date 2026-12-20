import { useQuery } from "@tanstack/solid-query";
import { createFileRoute, Outlet } from "@tanstack/solid-router";
import { convexQuery } from "@zelto/convex-solid";
import { Loading, Show } from "solid-js";
import { z } from "zod";
import { AppOverlays } from "~/components/apps/AppOverlays";
import { CommandMenu } from "~/components/CommandMenu";
import {
  CopilotButton,
  CopilotDock,
  CopilotInline,
  CopilotOverlays,
} from "~/components/copilot/Copilot";
import { CopilotProvider } from "~/components/copilot/layout";
import { StatusScreen } from "~/components/NotFound";
import { ShellSkeleton } from "~/components/Spinner";
import { AppShell } from "~/components/shell/AppShell";
import { Breadcrumbs } from "~/components/shell/Breadcrumbs";
import {
  BrandHeader,
  ProjectBreadcrumbs,
  ProjectNavigation,
  ProjectSwitcher,
  ProjectsGroup,
} from "~/components/shell/navigation";
import { t } from "~/i18n";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { WorkspaceContext } from "~/lib/workspace";

// Search params are lenient: an invalid value falls back to the default (router.tsx keeps the
// first of a repeated key), so a mangled link opens the page instead of an error.
const searchSchema = z.object({
  env: z.string().default("main").catch("main"),
});

export const Route = createFileRoute("/_authed/projects/$slug")({
  ssr: false,
  validateSearch: searchSchema,
  component: ProjectLayout,
  errorComponent: (props) => (
    <AppShell
      header={<BrandHeader />}
      navigation={<ProjectsGroup />}
      breadcrumbs={<Breadcrumbs crumbs={[{ label: t("common.projects") }]} />}
    >
      <StatusScreen
        icon={toAppError(props.error).code === "NOT_FOUND" ? "search" : "zap"}
        tone={toAppError(props.error).code === "NOT_FOUND" ? "neutral" : "danger"}
        title={
          toAppError(props.error).code === "NOT_FOUND"
            ? t("projectLayout.projectNotFound")
            : t("common.somethingWentWrong")
        }
        description={
          toAppError(props.error).code === "NOT_FOUND"
            ? t("projectLayout.itMayHaveBeenRenamedOr")
            : toAppError(props.error).message
        }
      />
    </AppShell>
  ),
});

function ProjectLayout() {
  const params = Route.useParams();
  const search = Route.useSearch();
  const workspace = useQuery(() =>
    convexQuery(api.projects.workspace, {
      slug: params().slug,
      environmentApiId: search().env,
    }),
  );

  return (
    // Remounts on another project, so its pages aren't created against the previous project's
    // workspace while the next one loads (e.g. "Open" after a clone, from Settings to Home).
    <Show when={params().slug} keyed>
      <Loading fallback={<ShellSkeleton label={t("projectLayout.loadingTheProject")} />}>
        {/* Pages read the workspace as they're created (e.g. in query options), so nothing
          below is created until it has loaded. */}
        <Show when={workspace.data}>
          <WorkspaceContext value={() => workspace.data}>
            {/* The Copilot in the layout the person chose (components/copilot/layout.tsx). */}
            <CopilotProvider>
              <AppShell
                header={<ProjectSwitcher />}
                navigation={<ProjectNavigation />}
                breadcrumbs={<ProjectBreadcrumbs />}
                actions={
                  <>
                    <CommandMenu />
                    <CopilotButton />
                  </>
                }
                aside={<CopilotDock />}
                pageEnd={<CopilotInline />}
              >
                <Outlet />
                {/* Dialogs and pickers apps open (components/apps, docs/APPS.md). */}
                <AppOverlays />
                <CopilotOverlays />
              </AppShell>
            </CopilotProvider>
          </WorkspaceContext>
        </Show>
      </Loading>
    </Show>
  );
}
