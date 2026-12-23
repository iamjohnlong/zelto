// One-command deploy to Convex Cloud, with the Studio as a static site on Vercel, Netlify or
// Cloudflare (docs/DEPLOY.md). Node built-ins only; the provider CLIs run through `pnpm dlx`.
//
//   pnpm deploy:cloud --host vercel|netlify|cloudflare [--project <name>] [--dry-run]
//   node scripts/deploy/deploy.mjs --build-only     # backend + Studio build, no upload (hosted CI)
//
// Needs CONVEX_DEPLOY_KEY (a production deploy key), or a Convex login with packages/backend linked
// to a Convex Cloud project (`convex dev --configure`), and the provider's login or token.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const backendDir = fileURLToPath(new URL("../../packages/backend", import.meta.url));
const clientDir = fileURLToPath(new URL("../../apps/studio/dist/client", import.meta.url));
const vercelDir = fileURLToPath(new URL("../../apps/studio/dist/vercel", import.meta.url));

// Provider CLIs, pinned. `pnpm dlx` rather than npx: npm refuses to run in this repo on any Node
// other than the root package.json's devEngines version, while pnpm downloads that runtime.
const VERCEL = ["dlx", "vercel@68.6.0"];
const NETLIFY = ["--package=netlify-cli@27.23.0", "dlx", "netlify"];
const WRANGLER = ["dlx", "wrangler@4.171.0"];

// `cli` runs the provider's CLI; `whoami` exits non-zero when not logged in (with --json for
// Netlify and Wrangler, whose plain output exits 0 either way).
const HOSTS = {
  vercel: { name: "Vercel", tokenVar: "VERCEL_TOKEN", cli: VERCEL, whoami: ["whoami"] },
  netlify: {
    name: "Netlify",
    tokenVar: "NETLIFY_AUTH_TOKEN",
    cli: NETLIFY,
    whoami: ["status", "--json"],
  },
  cloudflare: {
    name: "Cloudflare",
    tokenVar: "CLOUDFLARE_API_TOKEN",
    cli: WRANGLER,
    whoami: ["whoami", "--json"],
  },
};

const USAGE = `Usage: pnpm deploy:cloud --host vercel|netlify|cloudflare [options]

Deploys the Convex backend (with CONVEX_DEPLOY_KEY, or your Convex login), builds the Studio as a
static site for that deployment, and uploads it to the host.

Options:
  --host <host>      vercel, netlify or cloudflare
  --project <name>   Vercel project / Netlify site / Cloudflare Worker name
                     (default zelto-studio; Netlify needs it or NETLIFY_SITE_ID)
  --scope <team>     Vercel team slug, when your login can see more than one team
  --dry-run          print the commands without running them
  --build-only       deploy the backend and build the Studio, without uploading (for hosted CI)
  -h, --help         show this help

Environment:
  CONVEX_DEPLOY_KEY                     production deploy key (Convex dashboard → Settings); without
                                        it, your Convex login deploys the production deployment of
                                        the project packages/backend is linked to
  VERCEL_TOKEN                          or \`vercel login\`; VERCEL_ORG_ID + VERCEL_PROJECT_ID optional
  NETLIFY_AUTH_TOKEN, NETLIFY_SITE_ID   or \`netlify login\` and --project
  CLOUDFLARE_API_TOKEN                  or \`wrangler login\`; CLOUDFLARE_ACCOUNT_ID optional`;

let args;
try {
  args = parseArgs({
    options: {
      host: { type: "string" },
      project: { type: "string" },
      scope: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "build-only": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  }).values;
} catch (error) {
  fail(`${error.message}\n\n${USAGE}`);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const dryRun = args["dry-run"];
const buildOnly = args["build-only"];
const hostKey = args.host;
const host = HOSTS[hostKey];
if (!buildOnly && !host) {
  fail(
    hostKey
      ? `Unknown host "${hostKey}": use vercel, netlify or cloudflare.`
      : `--host is required.\n\n${USAGE}`,
  );
}

// ---- Preflight: everything that can be checked before anything is deployed ----
const problems = [];
const deployKey = process.env.CONVEX_DEPLOY_KEY;
// Without a key, `convex deploy` uses the Convex login and the project of the cloud deployment in
// packages/backend/.env.local (written by `convex dev --configure`); a local or anonymous
// deployment there has no production deployment to push to.
const linkedDeployment = deployKey ? undefined : linkedCloudDeployment();
if (!deployKey && !linkedDeployment) {
  problems.push(
    "No Convex deployment to push to. Either export CONVEX_DEPLOY_KEY (Convex dashboard → your project's production deployment → Settings → Deploy keys), or log in and link packages/backend to a Convex Cloud project: `cd packages/backend && pnpm exec convex login && pnpm exec convex dev --configure --once`.",
  );
} else if (!deployKey) {
  const login = spawnSync("pnpm", ["exec", "convex", "login", "status"], {
    cwd: backendDir,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (!/Status: Logged in/.test(`${login.stdout}${login.stderr}`)) {
    problems.push(
      "Not logged in to Convex: run `cd packages/backend && pnpm exec convex login`, or export CONVEX_DEPLOY_KEY.",
    );
  }
} else if (!buildOnly && deployKey.startsWith("preview:")) {
  // Hosted CI (--build-only) may use a preview key: Convex names the preview after the branch.
  problems.push(
    "CONVEX_DEPLOY_KEY is a preview deploy key; deploy:cloud needs a production deploy key.",
  );
}
if (host) {
  if (hostKey === "netlify" && !process.env.NETLIFY_SITE_ID && !args.project) {
    problems.push(
      "Netlify needs a site: set NETLIFY_SITE_ID, or pass --project <name> (created when missing; names are global, so pick a unique one).",
    );
  }
  if (!process.env[host.tokenVar]) {
    if (dryRun) {
      console.log(
        `[dry-run] ${host.tokenVar} is not set; a real run checks the login with: pnpm ${shell([...host.cli, ...host.whoami])}`,
      );
    } else {
      const login = spawnSync("pnpm", [...host.cli, ...host.whoami], {
        cwd: repoRoot,
        stdio: ["ignore", "ignore", "ignore"],
        timeout: 180_000,
      });
      if (login.status !== 0) {
        problems.push(
          `Not logged in to ${host.name}: set ${host.tokenVar}, or log in with \`pnpm ${shell([...host.cli, "login"])}\`.`,
        );
      }
    }
  }
}
if (problems.length > 0) {
  const list = problems.map((problem) => `  - ${problem}`).join("\n");
  if (!dryRun) fail(`Can't deploy yet:\n${list}`);
  console.log(`[dry-run] A real run would stop here:\n${list}\n`);
}

// ---- The setup code, set before the first push so a new install never runs without one ----
const setupCode = ensureSetupCode();

// ---- 1. Backend + Studio build: `convex deploy` runs the build with the deployment's URLs ----
run(
  "pnpm",
  [
    "exec",
    "convex",
    "deploy",
    "--cmd",
    "node ../../scripts/deploy/build-studio.mjs",
    "--cmd-url-env-var-name",
    "VITE_CONVEX_URL",
    // With a login instead of a key, `convex deploy` asks before pushing to production.
    ...(deployKey ? [] : ["--yes"]),
  ],
  { cwd: backendDir },
);

if (buildOnly) {
  console.log(`\nBuilt the Studio in ${relative(repoRoot, clientDir)}.`);
  if (setupCode) console.log(`\nSetup code for the first account: ${setupCode}`);
  process.exit(0);
}

// ---- 2. Upload the static Studio ----
let output = "";
if (hostKey === "vercel") {
  // Vercel's Build Output API: deploy the files as they are, with the SPA rewrite in config.json.
  step(
    `stage ${relative(repoRoot, clientDir)} as ${relative(repoRoot, vercelDir)}/.vercel/output`,
    () => {
      rmSync(vercelDir, { recursive: true, force: true });
      const staticDir = `${vercelDir}/.vercel/output/static`;
      mkdirSync(staticDir, { recursive: true });
      cpSync(clientDir, staticDir, {
        recursive: true,
        filter: (src) => basename(src) !== "_headers",
      });
      writeFileSync(
        `${vercelDir}/.vercel/output/config.json`,
        `${JSON.stringify(
          {
            version: 3,
            routes: [
              {
                src: "^/assets/(.*)$",
                headers: { "cache-control": "public, max-age=31536000, immutable" },
                continue: true,
              },
              {
                src: "^/(.*)$",
                headers: {
                  "content-security-policy": "frame-ancestors 'none'",
                  "x-frame-options": "DENY",
                  "x-robots-tag": "noindex, nofollow",
                },
                continue: true,
              },
              { handle: "filesystem" },
              { src: "^/(.*)$", dest: "/index.html" },
            ],
          },
          null,
          2,
        )}\n`,
      );
    },
  );
  output = run(
    "pnpm",
    withToken([
      ...VERCEL,
      "deploy",
      "--prebuilt",
      "--prod",
      "--yes",
      ...(process.env.VERCEL_PROJECT_ID
        ? []
        : ["--project", args.project ?? "zelto-studio", "--create-if-missing"]),
      ...(args.scope ? ["--scope", args.scope] : []),
    ]),
    { cwd: vercelDir, capture: true },
  );
} else if (hostKey === "netlify") {
  // Run from the repo root so the CLI applies netlify.toml (the SPA rewrite). In a monorepo the
  // CLI won't guess the app, hence `--filter`; `--dir` is absolute so it can't be read relative
  // to the app's directory.
  output = run(
    "pnpm",
    [
      ...NETLIFY,
      "deploy",
      "--filter",
      "@zelto/studio",
      "--prod",
      "--no-build",
      "--dir",
      clientDir,
      "--json",
      ...(process.env.NETLIFY_SITE_ID
        ? ["--site", process.env.NETLIFY_SITE_ID]
        : ["--site-name", args.project ?? "<site name>"]),
    ],
    { cwd: repoRoot, capture: true },
  );
} else {
  output = run(
    "pnpm",
    [
      ...WRANGLER,
      "deploy",
      "--config",
      "wrangler.toml",
      ...(args.project ? ["--name", args.project] : []),
    ],
    { cwd: repoRoot, capture: true },
  );
}

// ---- 3. Where it is, and what's left ----
const studioUrl = dryRun ? "<studio url>" : findStudioUrl(output);
// A production deploy key reads `prod:<deployment name>|<secret>`.
const deployment = /^prod:([a-z0-9-]+)\|/.exec(deployKey ?? "")?.[1];
const siteUrl = `https://${deployment ?? "<deployment>"}.convex.site`;
console.log(`
Studio: ${studioUrl ?? "(see the output above)"}${hostKey === "vercel" ? "\n        (production domain: https://<project>.vercel.app, or yours, in the Vercel dashboard)" : ""}
Convex: ${deployment ? `https://${deployment}.convex.cloud` : deployKey ? "(the deployment of CONVEX_DEPLOY_KEY)" : "(the production deployment printed above)"}

Next steps (in packages/backend${deployKey ? ", with CONVEX_DEPLOY_KEY still set" : "; with your login, add --prod to each env command"}):
  1. Tell Convex Auth where the Studio lives (OAuth redirects, email links, passkeys):
       pnpm exec convex env set ${deployKey ? "" : "--prod "}SITE_URL ${studioUrl ?? "<studio url>"}
     Use the Studio's final origin: a custom domain, if you add one, changes it.
  2. Optional:
       pnpm exec convex env set ANTHROPIC_API_KEY sk-ant-…   # Copilot, AI Assist (or OPENAI_API_KEY; docs/AI.md)
       pnpm exec convex env set AUTH_GITHUB_ID …              # and AUTH_GITHUB_SECRET; Google, Discord, Apple alike
       pnpm exec convex env set AUTH_RESEND_KEY …             # and AUTH_EMAIL_FROM: email sign-in links
     OAuth callbacks: ${siteUrl}/oauth/<provider>/callback. OAuth credentials take effect on
     the next push, so run this command again after setting them (docs/AUTH.md).
  3. Open the Studio and sign up: the first account becomes the instance owner.${
    setupCode
      ? `
     On a new install that account needs the setup code: ${setupCode}`
      : ""
  }`);

/** The cloud deployment packages/backend is linked to (`dev:<name>` in .env.local), if any. */
function linkedCloudDeployment() {
  const envFile = `${backendDir}/.env.local`;
  if (!existsSync(envFile)) return undefined;
  const value = /^CONVEX_DEPLOYMENT=([^\s#]+)/m.exec(readFileSync(envFile, "utf8"))?.[1];
  return value?.startsWith("dev:") ? value.slice(4) : undefined;
}

/**
 * Gives the target deployment a `ZELTO_SETUP_TOKEN`, the code its first account needs
 * (docs/AUTH.md), when it has none. Returns what to print: the code or, in CI, whose logs others
 * may read, the command that shows it; null when there was one already.
 */
function ensureSetupCode() {
  const name = "ZELTO_SETUP_TOKEN";
  // A preview key's deployment is created by the push itself, so there's nothing to set it on yet.
  if (deployKey?.startsWith("preview:")) return null;
  const env = (action) => ["exec", "convex", "env", ...(deployKey ? [] : ["--prod"]), action, name];
  const show = `pnpm ${shell(env("get"))}   (in packages/backend)`;
  if (dryRun) {
    console.log(`\n# set ${name} to a new random code, unless the deployment has one`);
    console.log(`$ (cd packages/backend && pnpm ${shell(env("get"))})`);
    console.log(
      `$ (cd packages/backend && pnpm ${shell(env("set"))})   # the code goes in on stdin`,
    );
    return "<setup code>";
  }
  const convexEnv = (action, input) => {
    const result = spawnSync("pnpm", env(action), {
      cwd: backendDir,
      input,
      stdio: ["pipe", "pipe", "pipe"],
      encoding: "utf8",
    });
    if (result.status !== 0) {
      fail(
        `Couldn't ${action} ${name} on the deployment:\n${result.error?.message ?? result.stderr}`,
      );
    }
    return result.stdout.trim();
  };
  // An unset variable prints nothing on stdout (the CLI says so on stderr and still exits with 0).
  if (convexEnv("get", "")) return null;
  const code = randomBytes(16).toString("hex");
  convexEnv("set", code);
  console.log(`\nSet ${name} on the deployment.`);
  return process.env.CI ? `run ${show}` : code;
}

// ---- helpers ----

/** Adds `--token` for Vercel when VERCEL_TOKEN is set (the other CLIs read their token variable). */
function withToken(argv) {
  return argv[1]?.startsWith("vercel@") && process.env.VERCEL_TOKEN
    ? [...argv, "--token", process.env.VERCEL_TOKEN]
    : argv;
}

/** Quotes arguments for printing, and hides the Vercel token. */
function shell(argv) {
  return argv
    .map((arg) => (arg === process.env.VERCEL_TOKEN ? "$VERCEL_TOKEN" : arg))
    .map((arg) => (/^[\w@%+=:,./$-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
    .join(" ");
}

/** Runs a command (or prints it in a dry run); with `capture`, echoes and returns its stdout. */
function run(command, argv, { cwd, capture = false }) {
  const where = relative(repoRoot, cwd) || ".";
  console.log(
    `\n$ ${where === "." ? "" : `(cd ${where} && `}${command} ${shell(argv)}${where === "." ? "" : ")"}`,
  );
  if (dryRun) return "";
  const result = spawnSync(command, argv, {
    cwd,
    stdio: ["inherit", capture ? "pipe" : "inherit", "inherit"],
    encoding: "utf8",
  });
  if (capture && result.stdout) process.stdout.write(result.stdout);
  if (result.error) fail(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0) fail(`\`${command} ${shell(argv)}\` exited with ${result.status}.`);
  return result.stdout ?? "";
}

/** Runs a file-system step, or describes it in a dry run. */
function step(description, action) {
  console.log(`\n# ${description}`);
  if (!dryRun) action();
}

/** The Studio's URL in the provider CLI's output. */
function findStudioUrl(text) {
  if (hostKey === "netlify") {
    try {
      const result = JSON.parse(text);
      return result.url ?? result.deploy_url;
    } catch {
      // Not JSON (an older CLI): fall through to the URL scan.
    }
  }
  const urls = text.match(/https:\/\/[^\s"'<>]+/g) ?? [];
  if (hostKey === "cloudflare")
    return urls.find((url) => url.includes(".workers.dev")) ?? urls.at(-1);
  return urls.at(-1);
}

function fail(message) {
  console.error(`deploy:cloud: ${message}`);
  process.exit(1);
}
