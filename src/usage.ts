import { execFile, type ExecException } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { storeDir } from "./paths.ts";
import type { Account } from "./store.ts";
import { agySignIn } from "./write.ts";

/**
 * Quota comes the way T3 Code reads it: the official `agy usage --json`, run
 * for one account, from a home folder of its own, no more than once every 5
 * minutes per account. agy-switch never calls Google's quota service itself.
 */
export const USAGE_FLOOR_MS = 5 * 60_000;

/** `agy usage` came in agy 1.5.22, the version T3 Code asks for to show limits. */
const AGY_USAGE_SINCE = "1.5.22";

export type UsageWindow = { window: string; left: number; resetsAt: string | null };
export type UsageGroup = { name: string; models: string[]; windows: UsageWindow[] };
export type Usage = { checkedAt: string; groups: UsageGroup[] };

type UsageOutput = {
  status?: string;
  command?: {
    name?: string;
    data?: {
      groups?: Array<{
        name?: string;
        description?: string;
        buckets?: Array<{ id?: string; name?: string; window?: string; remaining_fraction?: number; reset_time?: string | null }>;
      }>;
    };
  };
};

/** What `agy usage --json` prints, as limits per model group. */
export function parseUsage(stdout: string, checkedAt: string): Usage {
  let out: UsageOutput;
  try {
    out = JSON.parse(stdout.trim()) as UsageOutput;
  } catch {
    throw new Error("agy usage printed something that isn't JSON.");
  }
  if (out.status !== "SUCCESS" || out.command?.name !== "usage") {
    throw new Error(`agy usage didn't succeed (status ${out.status ?? "missing"}).`);
  }
  const groups = (out.command.data?.groups ?? [])
    .map((g) => ({
      name: g.name?.trim() || "Antigravity",
      models: (/^Models within this group:\s*(.+)$/i.exec(g.description ?? "")?.[1] ?? "")
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean),
      windows: (g.buckets ?? [])
        .filter((b) => typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction))
        .map((b) => ({
          window: b.window || b.name || b.id || "limit",
          left: Math.round(Math.max(0, Math.min(1, b.remaining_fraction!)) * 100),
          resetsAt: b.reset_time || null,
        })),
    }))
    .filter((g) => g.windows.length > 0);
  if (groups.length === 0) throw new Error("agy usage returned no limits.");
  return { checkedAt, groups };
}

/** agy's own settings, which must not point it at another home or sign-in. */
const AGY_ENV = /^(AGY_|GEMINI_|GOOGLE_)/i;

function failure(err: ExecException, stderr: string): Error {
  if (err.code === "ENOENT") return new Error("The agy CLI isn't installed or isn't on your PATH.");
  if (err.killed) return new Error("agy usage didn't answer within 30 seconds.");
  if (/unexpected argument "usage"/.test(stderr)) return new Error(`Update the agy CLI to ${AGY_USAGE_SINCE} or newer with: agy update`);
  if (/please sign in|not logged in/i.test(stderr)) {
    return new Error("Google no longer accepts this account's sign-in. Sign in again with: agy-switch add");
  }
  return new Error(`agy usage failed: ${stderr.trim().slice(0, 300) || err.message}`);
}

/**
 * Run `agy usage --json` as `account`: its sign-in goes in a fresh home folder,
 * read from a file rather than any keychain, and the folder is deleted after.
 */
export async function readUsage(account: Account): Promise<Usage> {
  mkdirSync(storeDir(), { recursive: true, mode: 0o700 });
  const home = mkdtempSync(join(storeDir(), "usage-"));
  try {
    const tokenDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(tokenDir, "antigravity-oauth-token"), agySignIn(account), { mode: 0o600 });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !AGY_ENV.test(k)) env[k] = v;
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      // The same switches T3 Code sets: file storage, never the keychain, and no self-update mid-read.
      SSH_CONNECTION: process.env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile("agy", ["usage", "--json"], { cwd: home, env, timeout: 30_000, maxBuffer: 256 * 1024 }, (err, out, stderr) =>
        err ? reject(failure(err, String(stderr))) : resolve(String(out)),
      ),
    );
    return parseUsage(stdout, new Date().toISOString());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Each window as it stands at `now`: one whose reset time has passed has refilled. */
export function windowsAt(group: UsageGroup, now: number): UsageWindow[] {
  return group.windows.map((w) => (w.resetsAt && Date.parse(w.resetsAt) <= now ? { ...w, left: 100, resetsAt: null } : w));
}

/** The limit that runs out first across `groups`, as it stands at `now`. */
export function tightest(groups: UsageGroup[], now: number): { left: number; limitedBy: string; resetsAt: string | null } | null {
  let low: { left: number; limitedBy: string; resetsAt: string | null } | null = null;
  for (const g of groups) {
    for (const w of windowsAt(g, now)) {
      if (!low || w.left < low.left) low = { left: w.left, limitedBy: `${g.name}, ${w.window}`, resetsAt: w.resetsAt };
    }
  }
  return low;
}

const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Group names a model or group name refers to: "claude" → Claude and GPT models, "hydrogen" → Gemini Models. */
export function matchGroups(names: { name: string; models: string[] }[], query: string): string[] {
  const wanted = words(query);
  const mentions = (text: string) => wanted.every((w) => words(text).includes(w));
  const byName = names.filter((g) => mentions(g.name));
  const hits = byName.length > 0 ? byName : names.filter((g) => g.models.some(mentions));
  return [...new Set(hits.map((g) => g.name))];
}
