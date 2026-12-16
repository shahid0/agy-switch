#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { login } from "./login.ts";
import { agySlots, harnessBinary, storePath, t3AcpRoot, t3SettingsPath, tildify } from "./paths.ts";
import { carryPluginOAuth } from "./plugin-auth.ts";
import {
  REQUIRED_SCOPES,
  canRunAgents,
  markUsed,
  missingScopes,
  readAccounts,
  recordImageLimit,
  removeAccount,
  saveUsage,
  scopeLabel,
  upsertAccount,
  type Account,
} from "./store.ts";
import { matchGroups, readUsage, tightest, USAGE_FLOOR_MS, windowsAt } from "./usage.ts";
import { activeAccounts, findT3AgyDirs, openInBrowser, t3KeychainIsolation, t3SignIns, writeAgy, writeT3 } from "./write.ts";

const HELP = `agy-switch switches the Google Antigravity account that T3 Code and the
agy CLI use. T3 Code and the agy CLI are switched separately; T3 Code is the default.

Commands
  current                   Which account T3 Code and the agy CLI use now
  list                      Saved accounts, their last quota reading, and which
                            can run agents
  usage [--cli]             Quota of the account T3 Code uses (--cli: the agy
                            CLI's), read with agy usage, at most every 5 minutes
  pick [--for <model>]      Rank accounts from saved quota readings. Doesn't
                            switch or read quota
  switch <account> [--cli | --both | --target t3|cli|agy|both]
                            Switch T3 Code's account by default. Add --cli for
                            the agy CLI, or --both for both
  ran-out image [<account>] --resets-in <wait>
                            Record that image generation ran out. Default: the
                            account T3 Code and the agy CLI use
  add [--browser]           Sign in with Google and save the account
  remove <account>          Delete a saved account
  doctor                    Check your setup
  agent                     Manual for AI agents

<account> is an email, the start of one, a name, or a number from list.
Add --json for JSON output. It works with every command except help and agent.

For AI agents
  Switch only when a run stops on a quota limit, then run it again.
    agy-switch usage --json                   # records the limit it stopped on
    agy-switch pick --json                    # --for image after an image call
    agy-switch switch <email> --json          # T3 Code (default)
    agy-switch switch <email> --cli --json    # the agy CLI
    agy-switch switch <email> --both --json   # both
  When an image call fails on quota, record it with agy-switch ran-out image
  --resets-in <wait>, then switch.
  More: agy-switch agent

Exit codes: 0 done, 1 something failed (network, sign-in, setup),
2 the command needs fixing (unknown account or flag, an account that can't run agents).
`;

type Flags = Record<string, string | true>;
type Parsed = { command: string; args: string[]; flags: Flags };

/** A failure the person can act on. `code` stays stable for --json callers. */
class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 = 1,
    readonly code = "failed",
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const usage = (message: string) => new CliError(message, 2, "usage");

const COMMANDS: Record<string, { flags: Record<string, "bool" | "value">; maxArgs: number }> = {
  current: { flags: { json: "bool" }, maxArgs: 0 },
  list: { flags: { json: "bool" }, maxArgs: 0 },
  pick: { flags: { json: "bool", for: "value", all: "bool" }, maxArgs: 0 },
  usage: { flags: { json: "bool", cli: "bool" }, maxArgs: 0 },
  switch: { flags: { json: "bool", target: "value", t3: "bool", cli: "bool", both: "bool" }, maxArgs: 1 },
  "ran-out": { flags: { json: "bool", "resets-in": "value" }, maxArgs: 2 },
  add: { flags: { json: "bool", browser: "bool", "no-browser": "bool", timeout: "value" }, maxArgs: 0 },
  remove: { flags: { json: "bool" }, maxArgs: 1 },
  doctor: { flags: { json: "bool" }, maxArgs: 0 },
  agent: { flags: {}, maxArgs: 0 },
  help: { flags: {}, maxArgs: 0 },
};

const ALIASES: Record<string, string> = {
  ls: "list",
  status: "current",
  use: "switch",
  best: "pick",
  rm: "remove",
  agents: "agent",
  manual: "agent",
};

export function parseArgs(argv: string[]): Parsed {
  const [first = "help", ...rest] = argv;
  const command = first === "--help" || first === "-h" ? "help" : (ALIASES[first] ?? first);
  const spec = COMMANDS[command];
  if (!spec) throw usage(`Unknown command "${first}". See the commands with: agy-switch help`);

  const parsed: Parsed = { command, args: [], flags: {} };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") return { command: "help", args: [], flags: {} };
    if (!arg.startsWith("-")) {
      parsed.args.push(arg);
      continue;
    }

    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    const kind = arg.startsWith("--") ? spec.flags[name] : undefined;
    if (!kind) {
      const known = Object.keys(spec.flags).map((f) => `--${f}`);
      const takes = known.length ? ` It takes ${known.join(", ")}.` : "";
      throw usage(`${command} doesn't take ${eq < 0 ? arg : arg.slice(0, eq)}.${takes}`);
    }
    if (kind === "bool") {
      if (eq >= 0) throw usage(`--${name} doesn't take a value.`);
      parsed.flags[name] = true;
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : rest[++i];
    if (!value || value.startsWith("--")) throw usage(`--${name} needs a value.`);
    parsed.flags[name] = value;
  }

  if (parsed.args.length > spec.maxArgs) {
    throw usage(`Didn't expect "${parsed.args[spec.maxArgs]}" after ${command}. See: agy-switch help`);
  }
  return parsed;
}

export function resolveAccount(ref: string, accounts: Account[]): Account {
  const needle = ref.trim().toLowerCase();
  if (!needle) throw usage("Give an account: an email, the start of one, a name, or a number from list.");

  const exact = accounts.find((a) => a.id.toLowerCase() === needle || a.email.toLowerCase() === needle);
  if (exact) return exact;

  const n = Number(needle);
  if (Number.isInteger(n) && n >= 1 && n <= accounts.length) return accounts[n - 1];

  const byName = accounts.filter((a) => a.name.toLowerCase() === needle);
  const hits =
    byName.length > 0
      ? byName
      : accounts.filter((a) => a.email.toLowerCase().startsWith(needle) || a.name.toLowerCase().startsWith(needle));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    const emails = hits.map((a) => a.email);
    throw new CliError(`"${ref}" matches ${emails.length} accounts: ${emails.join(", ")}. Use the full email.`, 2, "ambiguous", {
      candidates: emails,
    });
  }
  throw new CliError(`No saved account matches "${ref}". See your accounts with: agy-switch list`, 2, "not_found");
}

const printJson = (data: unknown) => console.log(JSON.stringify(data, null, process.stdout.isTTY ? 2 : undefined));
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const noAccounts = () => new CliError("No saved accounts yet. Add one with: agy-switch add", 2, "no_accounts");

const permissionText = (labels: string[]) =>
  labels.length === 1 ? `the ${labels[0]} permission` : `the ${labels.join(" and ")} permissions`;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "1h 36m", "5d", "12m": time between now and an ISO date, either way. */
function span(iso: string): string {
  const minutes = Math.round(Math.abs(Date.parse(iso) - Date.now()) / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.round(hours / 24)}d`;
  return hours < 10 && minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

const appNames = (targets: string[]) =>
  targets.map((t) => (t === "t3" ? "T3 Code" : "the agy CLI")).join(" and ");

/** "in use by T3 Code and the agy CLI", or "" when neither uses the account. */
const inUseBy = (active: { t3: boolean; agy: boolean }) => {
  const apps = (["t3", "agy"] as const).filter((t) => active[t]);
  return apps.length > 0 ? `in use by ${appNames(apps)}` : "";
};

function table(rows: string[][]) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) console.log(r.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd());
}

const IMAGE_GENERATION = "Image generation";

/** When image generation resets on the account, if ran-out recorded a limit that hasn't reset yet. */
const imageLimitResetsAt = (a: Account) =>
  a.imageLimit && Date.parse(a.imageLimit.resetsAt) > Date.now() ? a.imageLimit.resetsAt : null;

/** "12m ago", or "just now" within a minute. */
const ago = (iso: string) => (Date.now() - Date.parse(iso) < 60_000 ? "just now" : `${span(iso)} ago`);

const lastUsedText = (iso: string | null) => (iso ? ago(iso) : "never");

function cmdCurrent({ flags }: Parsed) {
  const active = activeAccounts(readAccounts());
  if (flags.json) return printJson(active);
  table([
    ["T3 Code", active.t3 ?? "none of your saved accounts"],
    ["agy CLI", active.agy ?? "none of your saved accounts"],
  ]);
}

/** The account's last reading as it stands now, with how old it is, or null when there's none. */
function quotaNow(a: Account, groups?: string[]) {
  if (!a.usage) return null;
  const now = Date.now();
  const pool = groups ? a.usage.groups.filter((g) => groups.includes(g.name)) : a.usage.groups;
  const low = tightest(pool, now);
  return low ? { ...low, checkedAt: a.usage.checkedAt } : null;
}

const quotaText = (q: ReturnType<typeof quotaNow>) =>
  q ? `${q.left}%, read ${ago(q.checkedAt)}` : "not read yet";

function cmdList({ flags }: Parsed) {
  const accounts = readAccounts();
  if (accounts.length === 0) {
    return flags.json ? printJson([]) : console.log("No saved accounts yet. Add one with: agy-switch add");
  }

  const active = activeAccounts(accounts);
  const rows = accounts.map((a, i) => ({
    index: i + 1,
    email: a.email,
    name: a.name,
    canRunAgents: canRunAgents(a),
    missingScopes: missingScopes(a).map(scopeLabel),
    active: { t3: active.t3 === a.email, agy: active.agy === a.email },
    quota: quotaNow(a),
    imageLimitResetsAt: imageLimitResetsAt(a),
    lastUsedAt: a.lastUsedAt,
  }));
  if (flags.json) return printJson(rows);

  table([
    ["#", "EMAIL", "NAME", "QUOTA LEFT", "LAST USED", "CAN RUN AGENTS", "IN USE BY", "IMAGES"],
    ...rows.map((r) => [
      String(r.index),
      r.email,
      r.name,
      quotaText(r.quota),
      lastUsedText(r.lastUsedAt),
      r.canRunAgents ? "yes" : `no, missing ${r.missingScopes.join(", ")}`,
      [r.active.t3 && "T3 Code", r.active.agy && "agy CLI"].filter(Boolean).join(", "),
      r.imageLimitResetsAt ? `ran out, resets in ${span(r.imageLimitResetsAt)}` : "",
    ]),
  ]);
  console.log("\nQuota left is each account's last agy usage reading, with limits past their reset time counted as full.");
}

/**
 * Ranks accounts from saved readings, never by reading quota: with --for
 * image, accounts whose image generation ran out go last; accounts in use go
 * after the rest; then the most quota left, an account never read counting as
 * full; then the least recently used.
 */
function cmdPick({ flags }: Parsed) {
  const accounts = readAccounts();
  if (accounts.length === 0) throw noAccounts();
  const pool = flags.all ? accounts : accounts.filter(canRunAgents);
  if (pool.length === 0) {
    throw new CliError(
      "None of your saved accounts can run agents: each is missing the aicode permission. Add one with: agy-switch add",
      2,
      "none_can_run_agents",
    );
  }

  const query = typeof flags.for === "string" ? flags.for : undefined;
  const forImage = query !== undefined && /^images?$/i.test(query);
  const known = new Map<string, { name: string; models: string[] }>();
  for (const a of accounts) for (const g of a.usage?.groups ?? []) known.set(g.name, g);
  let groups: string[] | undefined;
  if (query !== undefined && known.size > 0) {
    // Image generation uses the Gemini Models limits, plus one of its own that ran-out records.
    groups = matchGroups([...known.values()], forImage ? "gemini" : query);
    if (groups.length === 0 && !forImage) {
      const names = [...known.keys()];
      throw new CliError(`No model group matches "${query}". Groups: ${names.join(", ")}.`, 2, "no_match", { groups: names });
    }
  }

  const active = activeAccounts(accounts);
  const usedAt = (iso: string | null) => (iso ? Date.parse(iso) : 0);
  const candidates = pool
    .map((a) => ({
      email: a.email,
      name: a.name,
      active: { t3: active.t3 === a.email, agy: active.agy === a.email },
      quota: quotaNow(a, groups),
      imageLimitResetsAt: imageLimitResetsAt(a),
      lastUsedAt: a.lastUsedAt,
      ...(flags.all ? { canRunAgents: canRunAgents(a), missingScopes: missingScopes(a).map(scopeLabel) } : {}),
    }))
    .sort(
      (x, y) =>
        (forImage ? Number(Boolean(x.imageLimitResetsAt)) - Number(Boolean(y.imageLimitResetsAt)) : 0) ||
        Number(x.active.t3 || x.active.agy) - Number(y.active.t3 || y.active.agy) ||
        (y.quota?.left ?? 100) - (x.quota?.left ?? 100) ||
        usedAt(x.lastUsedAt) - usedAt(y.lastUsedAt),
    );

  const rankedBy =
    `${forImage ? "image generation not run out, then " : ""}not in use, ` +
    `then quota left${groups?.length ? ` on ${groups.join(" and ")}` : ""} from saved readings, then least recently used`;
  if (flags.json) return printJson({ rankedBy, candidates, next: "agy-switch switch <email> --json" });

  console.log(`Ranked by ${rankedBy}. An account never read counts as full.\n`);
  table(
    candidates.map((c, i) => [
      `${i + 1}`,
      c.email,
      quotaText(c.quota),
      `last used ${lastUsedText(c.lastUsedAt)}`,
      [
        inUseBy(c.active),
        c.imageLimitResetsAt && `image generation resets in ${span(c.imageLimitResetsAt)}`,
        "canRunAgents" in c && !c.canRunAgents && "can't run agents",
      ]
        .filter(Boolean)
        .join(", "),
    ]),
  );
  console.log("\nSwitch with: agy-switch switch <email>");
}

/**
 * The quota of the account an app uses now, read the way T3 Code reads it:
 * `agy usage --json`, one account, no more than once every 5 minutes.
 */
async function cmdUsage({ flags }: Parsed) {
  const accounts = readAccounts();
  if (accounts.length === 0) throw noAccounts();
  const app = flags.cli ? "agy" : "t3";
  const email = activeAccounts(accounts)[app];
  if (!email) {
    throw new CliError(
      `${appNames([app])} doesn't use a saved account, so there's no quota to read. Switch it with: agy-switch switch <account>${app === "agy" ? " --cli" : ""}`,
      2,
      "not_found",
    );
  }
  let account = accounts.find((a) => a.email === email)!;
  const age = account.usage ? Date.now() - Date.parse(account.usage.checkedAt) : Infinity;
  const cached = age < USAGE_FLOOR_MS;
  if (!cached) {
    saveUsage(account.id, await readUsage(account));
    account = readAccounts().find((a) => a.id === account.id)!;
  }
  const usage = account.usage!;
  const now = Date.now();
  const groups = usage.groups.map((g) => {
    const windows = windowsAt(g, now);
    return { name: g.name, models: g.models, left: Math.min(...windows.map((w) => w.left)), windows };
  });
  if (flags.json) return printJson({ email, app, checkedAt: usage.checkedAt, cached, groups });

  console.log(`${email}, in use by ${appNames([app])}. ${cached ? `Read ${ago(usage.checkedAt)}; agy-switch reads each account at most every 5 minutes.` : "Read just now with agy usage."}\n`);
  table(
    groups.map((g) => [
      `  ${g.name}`,
      g.windows.map((w) => `${w.window} ${w.left}%${w.left < 100 && w.resetsAt ? ` (resets in ${span(w.resetsAt)})` : ""}`).join("   "),
    ]),
  );
  const listed = groups.filter((g) => g.models.length > 0);
  if (listed.length > 0) {
    console.log("\nModels in each group:");
    table(listed.map((g) => [`  ${g.name}`, g.models.join(", ")]));
  }
}

type SwitchTarget = "t3" | "agy" | "both";

function resolveSwitchTarget(flags: Flags): SwitchTarget {
  const chosen: SwitchTarget[] = [];
  if (flags.t3) chosen.push("t3");
  if (flags.cli) chosen.push("agy");
  if (flags.both) chosen.push("both");
  if (typeof flags.target === "string") {
    const raw = flags.target.toLowerCase();
    if (raw === "t3") chosen.push("t3");
    else if (raw === "cli" || raw === "agy") chosen.push("agy");
    else if (raw === "both") chosen.push("both");
    else throw usage("--target must be t3, cli, agy or both.");
  }
  if (chosen.length > 1) throw usage("Use only one of --t3, --cli, --both or --target.");
  return chosen[0] ?? "t3";
}

const T3_SHARED_KEYCHAIN_WARNING = () =>
  `T3 Code shares the macOS keychain with the agy CLI. Set AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 on Antigravity in ${tildify(t3SettingsPath())} so T3 Code uses its own sign-in file.`;

function cmdSwitch({ args, flags }: Parsed) {
  if (!args[0]) throw usage("switch needs an account, such as: agy-switch switch you@example.com");
  const target = resolveSwitchTarget(flags);

  const accounts = readAccounts();
  const account = resolveAccount(args[0], accounts);
  const targets = target === "both" ? ["t3", "agy"] : [target];

  const missing = missingScopes(account).map(scopeLabel);
  if (targets.includes("t3") && missing.length > 0) {
    throw new CliError(
      `${account.email} can't run agents in T3 Code: its sign-in is missing ${permissionText(missing)}. ` +
        "Nothing was changed. To fix it, run agy-switch add and approve every permission for this account. " +
        "To see the accounts that can, run: agy-switch pick",
      2,
      "cannot_run_agents",
      { missingScopes: missing },
    );
  }
  const t3Dirs = targets.includes("t3") ? findT3AgyDirs() : [];
  if (targets.includes("t3") && t3Dirs.length === 0) {
    throw new CliError(
      `Couldn't find T3 Code's Antigravity profile under ${tildify(t3AcpRoot())}. ` +
        "Use Antigravity in T3 Code once, then try again. Nothing was changed.",
      1,
      "no_t3_signin",
    );
  }

  const before = activeAccounts(accounts);
  // The agy CLI first: its keychain write can fail, and then nothing was changed.
  if (targets.includes("agy")) writeAgy(account, accounts);
  if (targets.includes("t3")) writeT3(account, t3Dirs);
  markUsed(account.id);
  const pluginAuth = carryPluginOAuth(account, { updateUserScope: targets.includes("agy") });
  const t3IsolationWarning =
    target === "t3" && t3KeychainIsolation() === "shared" ? T3_SHARED_KEYCHAIN_WARNING() : undefined;

  const previous = Object.fromEntries(targets.map((t) => [t, before[t as "t3" | "agy"]]));
  // Running sessions save refreshed sign-ins back to their own token storage, so a session that
  // was running before the switch writes its account back. Tested 2026-11-20, with and without writer_id.
  const note =
    "Sessions already running keep the account they started with. When one refreshes its sign-in, within the hour, it writes that account back. " +
    "Before each batch, check agy-switch current, and switch again if it changed back.";
  if (flags.json) {
    return printJson({
      switchedTo: account.email,
      target,
      previous,
      ...(pluginAuth.carried.length > 0 ? { carriedPlugins: pluginAuth.carried } : {}),
      ...(pluginAuth.warning ? { pluginAuthWarning: pluginAuth.warning } : {}),
      ...(t3IsolationWarning ? { t3IsolationWarning } : {}),
      note,
    });
  }

  for (const t of targets) {
    const app = appNames([t]);
    const was = previous[t];
    if (was === account.email) console.log(`${app[0].toUpperCase()}${app.slice(1)} already uses ${account.email}.`);
    else if (was) console.log(`Switched ${app} from ${was} to ${account.email}.`);
    else console.log(`Switched ${app} to ${account.email}. It wasn't using a saved account before.`);
  }
  if (pluginAuth.carried.length > 0) {
    console.log(`Carried over plugin sign-in for ${pluginAuth.carried.join(", ")}.`);
  }
  if (pluginAuth.warning) console.log(pluginAuth.warning);
  if (t3IsolationWarning) console.log(t3IsolationWarning);
  console.log(note);
}

/** "4h57m19s" or "4h57m19.81s", the way Google's quotaResetDelay gives a wait, in milliseconds. */
export function parseWait(text: string): number | null {
  if (!/^(\d+(\.\d+)?[hms])+$/.test(text)) return null;
  const unit: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1000 };
  let ms = 0;
  for (const [, amount, u] of text.matchAll(/(\d+(?:\.\d+)?)([hms])/g)) ms += Number(amount) * unit[u];
  // No Google limit lasts longer than its weekly window.
  return ms > 0 && ms <= 7 * 24 * 3_600_000 ? ms : null;
}

function cmdRanOut({ args, flags }: Parsed) {
  if (args[0]?.toLowerCase() !== "image") {
    throw usage(
      "ran-out records image generation only, such as: agy-switch ran-out image --resets-in 4h57m19s.",
    );
  }
  const wait = typeof flags["resets-in"] === "string" ? parseWait(flags["resets-in"]) : null;
  if (!wait) throw usage("--resets-in takes the wait from the failed call, such as --resets-in 4h57m19s.");

  const accounts = readAccounts();
  // An image call in T3 Code runs on T3 Code's sign-in, and one in a terminal on the agy CLI's.
  // When they differ, only the caller knows which account the failed call used.
  const active = activeAccounts(accounts);
  const ref = args[1] ?? (active.t3 === active.agy ? active.agy : null);
  if (!ref) {
    const using = (email: string | null) => email ?? "an account that isn't saved here";
    throw usage(
      active.t3 === active.agy
        ? "Neither T3 Code nor the agy CLI uses a saved account. Name the account, such as: agy-switch ran-out image you@example.com --resets-in 4h57m19s"
        : `T3 Code uses ${using(active.t3)} and the agy CLI uses ${using(active.agy)}. ` +
            `Name the account whose image call failed, such as: agy-switch ran-out image ${active.t3 ?? active.agy} --resets-in 4h57m19s`,
    );
  }
  const account = resolveAccount(ref, accounts);
  const resetsAt = new Date(Date.now() + wait).toISOString();
  recordImageLimit(account.id, resetsAt);

  if (flags.json) return printJson({ ranOut: IMAGE_GENERATION, account: account.email, resetsAt, next: "agy-switch pick --for image --json" });
  console.log(`Recorded that image generation ran out on ${account.email}. It resets in ${span(resetsAt)}.`);
  console.log("Until then, pick --for image ranks it last. Find another account with: agy-switch pick --for image");
}

async function cmdAdd({ flags }: Parsed) {
  const seconds = flags.timeout === undefined ? 300 : Number(flags.timeout);
  if (!Number.isFinite(seconds) || seconds <= 0) throw usage("--timeout takes a number of seconds, such as --timeout 300.");
  const openBrowser = flags.browser === true && flags["no-browser"] !== true;
  // With --json, stdout carries only the result; the prompts go to stderr.
  const say = (text: string) => (flags.json ? console.error(text) : console.log(text));

  say("Starting Google sign-in…");
  const result = await login({
    timeoutMs: seconds * 1000,
    onUrl: (url) => {
      if (openBrowser) openInBrowser(url);
      say(
        openBrowser
          ? "\nOpened the sign-in page in your default browser. To add the account from another browser profile, open this link there:\n"
          : "\nOpen this link in the browser profile of the account you want to add:\n",
      );
      say(url);
      say(`\nWaiting for you to approve. This stops after ${seconds} seconds.`);
    },
  });

  const missing = REQUIRED_SCOPES.filter((s) => !result.grantedScopes.includes(s)).map(scopeLabel);
  if (missing.length > 0) {
    throw new CliError(
      `${result.email} signed in without ${permissionText(missing)}, so it can't run agents. It wasn't saved. ` +
        "Run agy-switch add again and approve every permission.",
      1,
      "missing_permission",
      { missingScopes: missing },
    );
  }

  const { account, replaced } = upsertAccount({
    id: randomUUID(),
    email: result.email,
    name: result.name || result.email,
    acpToken: result.acpToken,
    accessToken: result.accessToken,
    idToken: result.idToken,
    googleUserId: result.googleUserId,
    expiresAt: result.expiresAt,
    grantedScopes: result.grantedScopes,
    addedAt: new Date().toISOString(),
    lastUsedAt: null,
  });

  if (flags.json) return printJson({ added: account.email, replaced, canRunAgents: true });
  console.log(`\n${replaced ? "Updated" : "Added"} ${account.email}. It can run agents.`);
  console.log(`Switch to it with: agy-switch switch ${account.email}`);
}

function cmdRemove({ args, flags }: Parsed) {
  if (!args[0]) throw usage("remove needs an account, such as: agy-switch remove you@example.com");
  const accounts = readAccounts();
  const account = resolveAccount(args[0], accounts);
  const active = activeAccounts(accounts);
  removeAccount(account.id);

  const stillActive = (["t3", "agy"] as const).filter((t) => active[t] === account.email);
  if (flags.json) return printJson({ removed: account.email, stillActive });
  console.log(`Removed ${account.email} from your saved accounts.`);
  if (stillActive.length > 0) {
    console.log(`${appNames([...stillActive])} still use it until you switch to another account.`);
  }
  console.log("To revoke the access you approved at sign-in, go to https://myaccount.google.com/permissions");
}

function cmdAgent() {
  try {
    console.log(readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8"));
  } catch {
    throw new CliError("The agent manual, AGENTS.md, is missing from this install. Reinstall agy-switch.");
  }
}

function cmdDoctor({ flags }: Parsed) {
  const accounts = readAccounts();
  const harness = harnessBinary();
  const t3 = t3SignIns();
  const signedOut = t3.find((s) => !s.refreshToken);
  const active = activeAccounts(accounts);
  const checks = [
    {
      name: "accounts",
      ok: true,
      detail: `${plural(accounts.length, "saved account")} in ${tildify(storePath())}`,
    },
    {
      name: "sign-in",
      ok: Boolean(harness),
      detail: harness
        ? "Antigravity server found, so add can sign in"
        : "Antigravity server not found, so add can't sign in. Install T3 Code and use Antigravity in it once, or set AGY_SWITCH_HARNESS to an agy_acp_server.par file.",
    },
    {
      name: "t3",
      ok: t3.length > 0 && !signedOut,
      detail:
        t3.length === 0
          ? `No Antigravity profile under ${tildify(t3AcpRoot())}. Use Antigravity in T3 Code once.`
          : signedOut
            ? `Gemini runs can't sign in: ${tildify(signedOut.path)} holds no sign-in. Fix it with: agy-switch switch <account>`
            : `Uses ${active.t3 ?? "an account that isn't saved here"} (${plural(t3.length, "sign-in file")} under ${tildify(t3AcpRoot())})`,
    },
    {
      name: "agy",
      ok: true,
      detail: active.agy
        ? `Uses ${active.agy} (${process.platform === "darwin" ? "keychain, then " : ""}${tildify(agySlots()[0].tokenPath)})`
        : "Not using a saved account. Switch it with: agy-switch switch <account> --cli",
    },
  ];
  const isolation = t3KeychainIsolation();
  if (isolation !== "not_applicable") {
    checks.push({
      name: "t3-isolation",
      ok: isolation === "isolated",
      detail:
        isolation === "isolated"
          ? "T3 Code keeps its sign-in out of the macOS keychain (AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set)"
          : T3_SHARED_KEYCHAIN_WARNING(),
    });
  }
  const ok = checks.every((c) => c.ok);
  if (!ok) process.exitCode = 1;
  if (flags.json) return printJson({ ok, checks });

  const labels: Record<string, string> = {
    accounts: "Accounts",
    "sign-in": "Sign-in",
    t3: "T3 Code",
    agy: "agy CLI",
    "t3-isolation": "T3 isolation",
  };
  table(checks.map((c) => [c.ok ? "ok" : "FAIL", labels[c.name], c.detail]));
}

const RUN: Record<string, (p: Parsed) => void | Promise<void>> = {
  current: cmdCurrent,
  list: cmdList,
  pick: cmdPick,
  usage: cmdUsage,
  switch: cmdSwitch,
  "ran-out": cmdRanOut,
  add: cmdAdd,
  remove: cmdRemove,
  doctor: cmdDoctor,
  agent: cmdAgent,
  help: () => console.log(HELP),
};

export async function main(argv: string[]) {
  try {
    const parsed = parseArgs(argv);
    await RUN[parsed.command](parsed);
  } catch (err) {
    const e = err instanceof CliError ? err : new CliError(errorText(err));
    if (argv.includes("--json")) printJson({ error: { code: e.code, message: e.message, ...e.extra } });
    else console.error(`agy-switch: ${e.message}`);
    process.exitCode = e.exitCode;
  }
}
