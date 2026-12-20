import type { JSX } from "@solidjs/web";
import { useQuery } from "@tanstack/solid-query";
import { useNavigate } from "@tanstack/solid-router";
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/solid/menu";
import { convexQuery, useConvexAuth } from "@zelto/convex-solid";
import {
  Avatar,
  Icon,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
  Skeleton,
  sidebarItemClass,
} from "@zelto/ui";
import { createSignal, For, Loading, onSettled, Show } from "solid-js";
import { t } from "~/i18n";
import { api } from "~/lib/convex";
import { followSystemTheme, setTheme, storedTheme, type ThemeChoice } from "~/lib/theme";
import { NotificationsMenu } from "./Notifications";

/**
 * The Studio's frame: a collapsible sidebar (header, navigation, account) beside the page, whose
 * header shows the sidebar toggle and breadcrumbs. `aside` is a column after the page (the
 * docked Copilot); `pageEnd` sits at the end of the page's scrolling area (its inline ask bar).
 */
export function AppShell(props: {
  header: JSX.Element;
  navigation: JSX.Element;
  breadcrumbs: JSX.Element;
  actions?: JSX.Element;
  aside?: JSX.Element;
  pageEnd?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <SidebarProvider>
      <Sidebar label={t("common.studio")}>
        <SidebarHeader>{props.header}</SidebarHeader>
        <SidebarContent>{props.navigation}</SidebarContent>
        <SidebarFooter>
          <Loading
            fallback={
              <div class="flex h-12 items-center gap-2.5 px-2" aria-hidden="true">
                <Skeleton class="size-8 rounded-full" />
                <div class="flex flex-1 flex-col gap-1.5">
                  <Skeleton class="h-3 w-16" />
                  <Skeleton class="h-2.5 w-10" />
                </div>
              </div>
            }
          >
            <AccountMenu />
          </Loading>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <header class="@container/header sticky top-0 z-20 flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface/85 px-3 backdrop-blur-md sm:px-4">
          <SidebarTrigger />
          <div class="me-1 h-4 w-px bg-line" />
          {props.breadcrumbs}
          <div class="ms-auto flex items-center gap-1.5">
            {props.actions}
            <NotificationsMenu />
          </div>
        </header>
        <main class="min-w-0 flex-1">{props.children}</main>
        {props.pageEnd}
      </SidebarInset>
      {props.aside}
    </SidebarProvider>
  );
}

/** A rounded square with an initial, standing in for a project's or the product's logo. */
export function Monogram(props: { text: string }) {
  return (
    <span
      aria-hidden="true"
      class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-linear-to-br from-indigo-500 to-violet-600 text-sm font-semibold text-white uppercase shadow-sm ring-1 ring-white/20 ring-inset"
    >
      {props.text.trim().charAt(0)}
    </span>
  );
}

const THEMES: { value: ThemeChoice; label: string; icon: "sun" | "moon" | "appWindow" }[] = [
  {
    value: "light",
    get label() {
      return t("appShell.light");
    },
    icon: "sun",
  },
  {
    value: "dark",
    get label() {
      return t("appShell.dark");
    },
    icon: "moon",
  },
  {
    value: "system",
    get label() {
      return t("common.system");
    },
    icon: "appWindow",
  },
];

const ROLE_LABELS: Record<string, string> = {
  get owner() {
    return t("common.owner");
  },
  get admin() {
    return t("common.admin");
  },
  get member() {
    return t("common.member");
  },
};

function AccountMenu() {
  const auth = useConvexAuth();
  const navigate = useNavigate();
  const me = useQuery(() => convexQuery(api.instance.me, {}));
  const name = () => me.data.username ?? t("common.account");
  const [theme, setThemeChoice] = createSignal<ThemeChoice>("system");
  onSettled(() => {
    setThemeChoice(storedTheme());
    return followSystemTheme();
  });

  return (
    <Menu
      onAction={(value) => {
        if (value === "projects") void navigate({ to: "/projects" });
        if (value === "account") void navigate({ to: "/account" });
        if (value === "organization") void navigate({ to: "/organization" });
        if (value === "sign-out") void auth.signOut();
        const choice = THEMES.find((option) => `theme:${option.value}` === value);
        if (choice) {
          setTheme(choice.value);
          setThemeChoice(choice.value);
        }
      }}
    >
      <MenuTrigger
        class={sidebarItemClass("lg")}
        aria-label={t("appShell.account", { name: name() })}
      >
        <span class="flex size-8 shrink-0 items-center justify-center">
          <Avatar name={name()} size="md" />
        </span>
        <span class="flex min-w-0 flex-1 flex-col leading-tight">
          <span class="truncate font-medium">{name()}</span>
          <span class="truncate text-xs text-muted">{ROLE_LABELS[me.data.role ?? ""] ?? "—"}</span>
        </span>
        <Icon name="chevronsUpDown" class="ms-auto size-4 text-muted" />
      </MenuTrigger>
      <MenuContent side="top" align="start" class="min-w-56">
        <MenuGroup>
          <MenuGroupLabel>{t("appShell.signedInAs", { name: name() })}</MenuGroupLabel>
          <MenuItem value="projects">
            <Icon name="layoutGrid" />
            {t("appShell.allProjects")}
          </MenuItem>
          <MenuItem value="account">
            <Icon name="key" />
            {t("common.account")}
          </MenuItem>
          <Show when={me.data.role === "owner" || me.data.role === "admin"}>
            <MenuItem value="organization">
              <Icon name="users" />
              {t("appShell.organization")}
            </MenuItem>
          </Show>
        </MenuGroup>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>{t("common.theme")}</MenuGroupLabel>
          <For each={THEMES}>
            {(option) => (
              <MenuItem value={`theme:${option.value}`}>
                <Icon name={option.icon} />
                <span class="flex-1">{option.label}</span>
                <Show when={theme() === option.value}>
                  <Icon name="check" label={t("appShell.currentTheme")} />
                </Show>
              </MenuItem>
            )}
          </For>
        </MenuGroup>
        <MenuSeparator />
        <MenuItem value="sign-out">
          <Icon name="logOut" />
          {t("appShell.signOut")}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
