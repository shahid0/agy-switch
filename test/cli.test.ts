import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, parseArgs, parseWait, resolveAccount } from "../src/cli.ts";
import { readKeychain, writeKeychain } from "../src/keychain.ts";
import { antigravityConfigDir, credentialUserScopePath, PLUGIN_KEYCHAIN_SERVICE, pluginSecretsPath } from "../src/paths.ts";
import { userScopeForId } from "../src/plugin-auth.ts";
import type { Account } from "../src/store.ts";
import { ownKeychain } from "./keychain.ts";

const macOS = process.platform === "darwin";

const SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/aicode",
];

const account = (key: string, over: Partial<Account> = {}): Account => ({
  id: `id-${key}`,
  email: `${key}@example.com`,
  name: key,
  acpToken: {
    client_id: "cid",
    client_secret: "secret",
    refresh_token: `rt-${key}`,
    token_uri: "https://oauth2.googleapis.com/token",
    scopes: [],
  },
  grantedScopes: SCOPES,
  addedAt: "2026-01-01T00:00:00.000Z",
  lastUsedAt: null,
  ...over,
});

describe("parseArgs", () => {
  test("a flag before the account doesn't swallow it", () => {
    expect(parseArgs(["switch", "--json", "ben"])).toEqual({ command: "switch", args: ["ben"], flags: { json: true } });
  });

  test("accepts --flag=value", () => {
    expect(parseArgs(["switch", "ben", "--target=both"]).flags.target).toBe("both");
  });

  test("rejects a flag the command doesn't take, and names the ones it does", () => {
    expect(() => parseArgs(["pick", "--target", "t3"])).toThrow("pick doesn't take --target. It takes --json, --for, --all.");
  });

  test("rejects a value flag with no value", () => {
    expect(() => parseArgs(["pick", "--for"])).toThrow("--for needs a value.");
    expect(() => parseArgs(["pick", "--for", "--json"])).toThrow("--for needs a value.");
  });

  test("rejects extra arguments", () => {
    expect(() => parseArgs(["switch", "a", "b"])).toThrow('Didn\'t expect "b" after switch.');
  });

  test("maps aliases, --help and no arguments", () => {
    expect(parseArgs(["use", "ben"]).command).toBe("switch");
    expect(parseArgs(["switch", "--help"]).command).toBe("help");
    expect(parseArgs([]).command).toBe("help");
  });

  test("rejects an unknown command", () => {
    expect(() => parseArgs(["swich"])).toThrow('Unknown command "swich".');
  });
});

describe("parseWait", () => {
  test("reads a wait the way Google's quotaResetDelay writes it", () => {
    expect(parseWait("4h57m19s")).toBe(17_839_000);
    expect(parseWait("4h57m19.813291527s")).toBeCloseTo(17_839_813.29, 1);
    expect(parseWait("5h")).toBe(18_000_000);
    expect(parseWait("90m")).toBe(5_400_000);
  });

  test("rejects anything else, a wait of nothing, and one longer than a week", () => {
    for (const text of ["", "soon", "4 hours", "500ms", "0s", "-1h", "169h", "999999999999999h"]) expect(parseWait(text)).toBeNull();
    expect(parseWait("168h")).toBe(604_800_000);
  });
});

describe("resolveAccount", () => {
  const accounts = [
    account("ana", { name: "Ana Work" }),
    account("ana.personal", { name: "Ana Personal" }),
    account("ben", { name: "Ben" }),
  ];

  test("matches an email exactly, ignoring case", () => {
    expect(resolveAccount("ANA@example.com", accounts).email).toBe("ana@example.com");
  });

  test("matches a name, a unique prefix, or a number from list", () => {
    expect(resolveAccount("ana personal", accounts).email).toBe("ana.personal@example.com");
    expect(resolveAccount("be", accounts).email).toBe("ben@example.com");
    expect(resolveAccount("3", accounts).email).toBe("ben@example.com");
  });

  test("an ambiguous prefix lists the candidates instead of guessing", () => {
    expect(() => resolveAccount("ana", accounts)).toThrow(
      '"ana" matches 2 accounts: ana@example.com, ana.personal@example.com. Use the full email.',
    );
  });

  test("an unknown account says how to see the saved ones", () => {
    expect(() => resolveAccount("zed", accounts)).toThrow('No saved account matches "zed". See your accounts with: agy-switch list');
  });
});

describe("commands", () => {
  const originalPath = process.env.PATH;
  let home: string;
  let printed: string[];
  /** Fails any network call: only add reaches Google, to sign in. */
  let network: ReturnType<typeof spyOn>;
  /** The agy folder in T3 Code's profile, where its Gemini runs read their sign-in. */
  const t3Dir = () => join(home, ".t3/userdata/providers/antigravity/i1/antigravity-acp");
  const t3File = () => join(t3Dir(), "antigravity-oauth-token");
  /** What T3 Code's old Antigravity server signed in with. */
  const t3Legacy = () => join(t3Dir(), "acp_token.json");
  const agyFile = () => join(home, ".gemini/antigravity-cli/antigravity-oauth-token");
  const holder = (path: string) => {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return raw.refresh_token ?? raw.token?.refresh_token;
  };
  /** Sign the agy CLI in through its file, as the account `key`, or as no saved account. */
  const agyUses = (key: string) => {
    mkdirSync(join(agyFile(), ".."), { recursive: true });
    writeFileSync(agyFile(), JSON.stringify({ token: { refresh_token: `rt-${key}` } }));
  };
  const goKeyring = (json: unknown) => `go-keyring-base64:${Buffer.from(JSON.stringify(json)).toString("base64")}`;
  /** The agy CLI's keychain sign-in, decoded the way go-keyring stores it. */
  const agyKeychain = (item = "antigravity") => {
    const value = readKeychain("gemini", item);
    expect(value).toStartWith("go-keyring-base64:");
    return JSON.parse(Buffer.from(value!.slice("go-keyring-base64:".length), "base64").toString("utf8"));
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agy-switch-cli-"));
    process.env.HOME = home;
    if (macOS) ownKeychain(home);
    const accounts = [account("ana"), account("ben"), account("cleo", { grantedScopes: SCOPES.slice(0, 2) })];
    mkdirSync(join(home, ".agy-switch"), { recursive: true });
    writeFileSync(join(home, ".agy-switch/accounts.json"), JSON.stringify({ version: 1, accounts }));
    mkdirSync(t3Dir(), { recursive: true });
    writeFileSync(t3File(), JSON.stringify({ token: { refresh_token: "rt-ana" } }));
    printed = [];
    spyOn(console, "log").mockImplementation((line) => void printed.push(String(line)));
    spyOn(console, "error").mockImplementation((line) => void printed.push(String(line)));
    network = spyOn(globalThis, "fetch").mockImplementation(((input: RequestInfo | URL) => {
      throw new Error(`unexpected network call to ${String(input)}`);
    }) as unknown as typeof fetch);
  });

  afterEach(() => {
    mock.restore();
    process.exitCode = 0;
    process.env.PATH = originalPath;
  });

  test("refuses an account that can't run agents, with exit code 2, and writes nothing", async () => {
    await main(["switch", "cleo", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(printed[0]).error).toMatchObject({ code: "cannot_run_agents", missingScopes: ["aicode"] });
    expect(holder(t3File())).toBe("rt-ana");
  });

  test("switch defaults to T3 Code only, and --cli / --both switch the agy CLI or both", async () => {
    await main(["switch", "ben", "--json"]);
    expect(JSON.parse(printed[0])).toMatchObject({
      switchedTo: "ben@example.com",
      target: "t3",
      previous: { t3: "ana@example.com" },
    });
    expect(holder(t3File())).toBe("rt-ben");
    expect(existsSync(agyFile())).toBe(false);
    if (macOS) expect(readKeychain("gemini", "antigravity")).toBeNull();

    await main(["switch", "ana", "--cli", "--json"]);
    expect(JSON.parse(printed[1])).toMatchObject({
      switchedTo: "ana@example.com",
      target: "agy",
      previous: { agy: null },
    });
    expect(holder(t3File())).toBe("rt-ben");
    expect(holder(agyFile())).toBe("rt-ana");

    await main(["switch", "ben", "--both", "--json"]);
    expect(JSON.parse(printed[2])).toMatchObject({
      switchedTo: "ben@example.com",
      target: "both",
      previous: { t3: "ben@example.com", agy: "ana@example.com" },
    });
    expect(holder(t3File())).toBe("rt-ben");
    expect(holder(agyFile())).toBe("rt-ben");
  });

  test("--target cli, --target agy, --target t3 and --target both work, and conflicting target flags fail with exit code 2", async () => {
    await main(["switch", "ben", "--target", "cli", "--json"]);
    expect(JSON.parse(printed[0])).toMatchObject({ switchedTo: "ben@example.com", target: "agy", previous: { agy: null } });
    expect(holder(agyFile())).toBe("rt-ben");
    expect(holder(t3File())).toBe("rt-ana");

    await main(["switch", "ben", "--target", "both", "--json"]);
    expect(JSON.parse(printed[1])).toMatchObject({
      switchedTo: "ben@example.com",
      target: "both",
      previous: { t3: "ana@example.com", agy: "ben@example.com" },
    });
    expect(holder(t3File())).toBe("rt-ben");
    expect(holder(agyFile())).toBe("rt-ben");

    await main(["switch", "ana", "--cli", "--both", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(printed[2]).error).toMatchObject({
      code: "usage",
      message: "Use only one of --t3, --cli, --both or --target.",
    });

    process.exitCode = 0;
    await main(["switch", "ana", "--cli", "--target", "t3", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(printed[3]).error.code).toBe("usage");
  });

  test("switch signs T3 Code's Gemini runs in through the token file agy reads in its profile, even when there's none yet", async () => {
    rmSync(t3File());
    await main(["switch", "ben", "--target", "t3", "--json"]);
    expect(JSON.parse(printed[0]).previous).toEqual({ t3: null });
    expect(JSON.parse(readFileSync(t3File(), "utf8"))).toEqual({
      token: { access_token: "", token_type: "Bearer", refresh_token: "rt-ben", expiry: expect.any(String) },
      auth_method: "consumer",
      id_token_email: "ben@example.com",
    });
    expect(statSync(t3File()).mode & 0o777).toBe(0o600);
    // No acp_token.json made up, and no temporary file left behind.
    expect(readdirSync(t3Dir())).toEqual(["antigravity-oauth-token"]);
  });

  test("switch keeps acp_token.json in step where T3 Code's old Antigravity server left one, and keeps the first sign-ins it replaces", async () => {
    writeFileSync(t3Legacy(), JSON.stringify(account("ana").acpToken));
    await main(["switch", "ben", "--target", "t3", "--json"]);
    expect(holder(t3File())).toBe("rt-ben");
    expect(JSON.parse(readFileSync(t3Legacy(), "utf8"))).toEqual(account("ben").acpToken);
    expect(holder(`${t3File()}.bak`)).toBe("rt-ana");
    expect(holder(`${t3Legacy()}.bak`)).toBe("rt-ana");
  });

  test("current reads T3 Code's account from the token file its Gemini runs read, not acp_token.json", async () => {
    writeFileSync(t3Legacy(), JSON.stringify(account("ben").acpToken));
    await main(["current", "--json"]);
    expect(JSON.parse(printed[0]).t3).toBe("ana@example.com");
  });

  test("doctor fails while T3 Code's Gemini runs have no sign-in, and passes once switch writes one", async () => {
    // What T3 Code 0.1.12 found: only the old server's acp_token.json, which agy doesn't read.
    rmSync(t3File());
    writeFileSync(t3Legacy(), JSON.stringify(account("ana").acpToken));
    const t3Check = () => JSON.parse(printed.at(-1)!).checks.find((c: { name: string }) => c.name === "t3");

    await main(["doctor", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(t3Check()).toEqual({
      name: "t3",
      ok: false,
      detail:
        "Gemini runs can't sign in: ~/.t3/userdata/providers/antigravity/i1/antigravity-acp/antigravity-oauth-token holds no sign-in. " +
        "Fix it with: agy-switch switch <account>",
    });

    await main(["switch", "ana", "--json"]);
    await main(["doctor", "--json"]);
    expect(t3Check()).toEqual({
      name: "t3",
      ok: true,
      detail: "Uses ana@example.com (1 sign-in file under ~/.t3/userdata/providers/antigravity)",
    });
  });

  test.skipIf(!macOS)("doctor and switch warn when T3 Code's Antigravity provider lacks AGY_CLI_FORCE_FILE_TOKEN_STORAGE", async () => {
    const settingsPath = join(home, ".t3/userdata/settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({ providerInstances: { agy: { driver: "antigravity", enabled: true } } }),
    );
    const isoCheck = () => JSON.parse(printed.at(-1)!).checks.find((c: { name: string }) => c.name === "t3-isolation");

    await main(["doctor", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(isoCheck()).toMatchObject({
      name: "t3-isolation",
      ok: false,
      detail: expect.stringContaining("AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1"),
    });

    process.exitCode = 0;
    await main(["switch", "ben", "--json"]);
    expect(JSON.parse(printed.at(-1)!).t3IsolationWarning).toContain("AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1");

    writeFileSync(
      settingsPath,
      JSON.stringify({
        providerInstances: {
          agy: {
            driver: "antigravity",
            enabled: true,
            environment: [{ name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", value: "1", sensitive: false }],
          },
        },
      }),
    );

    await main(["doctor", "--json"]);
    expect(isoCheck()).toMatchObject({
      name: "t3-isolation",
      ok: true,
      detail: expect.stringContaining("AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
    });

    await main(["switch", "ana", "--json"]);
    expect(JSON.parse(printed.at(-1)!).t3IsolationWarning).toBeUndefined();
  });

  test("switch without a T3 Code profile changes nothing and says how to make one", async () => {
    rmSync(join(home, ".t3"), { recursive: true });
    await main(["switch", "ben", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(printed[0]).error).toMatchObject({
      code: "no_t3_signin",
      message:
        "Couldn't find T3 Code's Antigravity profile under ~/.t3/userdata/providers/antigravity. " +
        "Use Antigravity in T3 Code once, then try again. Nothing was changed.",
    });
    expect(existsSync(agyFile())).toBe(false);
  });

  test.skipIf(!macOS)("switch --target agy writes the agy CLI's keychain item and its file, in the CLI's format", async () => {
    await main(["switch", "ben", "--target", "agy", "--json"]);
    const signIn = {
      token: { access_token: "", token_type: "Bearer", refresh_token: "rt-ben", expiry: expect.any(String) },
      auth_method: "consumer",
      id_token_email: "ben@example.com",
    };
    expect(agyKeychain()).toEqual(signIn);
    expect(JSON.parse(readFileSync(agyFile(), "utf8"))).toEqual(signIn);
    expect(holder(t3File())).toBe("rt-ana");
  });

  test.skipIf(!macOS)("current reads the agy CLI's keychain before its file, and switch keeps the first unsaved sign-in it replaces", async () => {
    agyUses("ana");
    await main(["current", "--json"]);
    expect(JSON.parse(printed[0]).agy).toBe("ana@example.com");

    // The CLI's own login, to an account that isn't saved here.
    const ownLogin = goKeyring({ token: { refresh_token: "rt-own-login" }, auth_method: "consumer", writer_id: "w" });
    writeKeychain("gemini", "antigravity", ownLogin);
    await main(["current", "--json"]);
    expect(JSON.parse(printed[1]).agy).toBeNull();

    await main(["switch", "ben", "--target", "agy", "--json"]);
    expect(JSON.parse(printed[2]).previous).toEqual({ agy: null });
    await main(["switch", "ana", "--target", "agy", "--json"]);
    expect(JSON.parse(printed[3]).previous).toEqual({ agy: "ben@example.com" });
    await main(["current", "--json"]);
    expect(JSON.parse(printed[4]).agy).toBe("ana@example.com");

    const bak = join(home, ".agy-switch/agy-cli-keychain.bak");
    expect(readFileSync(bak, "utf8")).toBe(ownLogin);
    expect(statSync(bak).mode & 0o777).toBe(0o600);
  });

  test("with agy's unified sign-in, current reads the place agy reads, and switch keeps both places on the same account", async () => {
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(join(home, ".gemini/antigravity-unified-session"), "");
    const unifiedFile = `${agyFile()}-unified`;
    // What agy ignores now: the sign-in in its original file.
    agyUses("ana");
    await main(["current", "--json"]);
    expect(JSON.parse(printed[0]).agy).toBeNull();

    const ownLogin = goKeyring({ token: { refresh_token: "rt-own-login" }, auth_method: "consumer" });
    if (macOS) writeKeychain("gemini", "antigravity-unified", ownLogin);
    await main(["switch", "ben", "--cli", "--json"]);
    expect(JSON.parse(printed[1]).previous).toEqual({ agy: null });
    expect(holder(unifiedFile)).toBe("rt-ben");
    expect(holder(agyFile())).toBe("rt-ben");
    if (macOS) {
      expect(agyKeychain("antigravity-unified").token.refresh_token).toBe("rt-ben");
      expect(agyKeychain().token.refresh_token).toBe("rt-ben");
      expect(readFileSync(join(home, ".agy-switch/agy-cli-keychain-unified.bak"), "utf8")).toBe(ownLogin);
    }

    await main(["current", "--json"]);
    expect(JSON.parse(printed[2]).agy).toBe("ben@example.com");

    // agy drops the marker itself when it goes back to the original place.
    rmSync(join(home, ".gemini/antigravity-unified-session"));
    await main(["current", "--json"]);
    expect(JSON.parse(printed[3]).agy).toBe("ben@example.com");
  });

  test.skipIf(!macOS)("switch keeps no copy of a saved account's keychain sign-in", async () => {
    await main(["switch", "ben", "--target", "agy", "--json"]);
    await main(["switch", "ana", "--target", "agy", "--json"]);
    expect(JSON.parse(printed[1]).previous).toEqual({ agy: "ben@example.com" });
    expect(existsSync(join(home, ".agy-switch/agy-cli-keychain.bak"))).toBe(false);
  });

  test.skipIf(!macOS)("a switch the keychain refuses changes nothing", async () => {
    writeFileSync(
      join(home, ".agy-switch/accounts.json"),
      JSON.stringify({ version: 1, accounts: [account("ana"), account("ben", { accessToken: "a".repeat(4000) })] }),
    );
    await main(["switch", "ben", "--target", "both", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(printed[0]).error.message).toBe(
      "Couldn't write the agy CLI's sign-in to your keychain, so it still uses the account it had. Details: The sign-in is too long for the keychain.",
    );
    expect(readKeychain("gemini", "antigravity")).toBeNull();
    expect(existsSync(agyFile())).toBe(false);
    expect(holder(t3File())).toBe("rt-ana");
  });

  test("an ambiguous account in --json mode returns the candidates as data", async () => {
    writeFileSync(
      join(home, ".agy-switch/accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [account("ana", { name: "Ana Work" }), account("ana.personal", { name: "Ana Personal" })],
      }),
    );
    await main(["switch", "ana", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(printed[0]).error).toMatchObject({
      code: "ambiguous",
      candidates: ["ana@example.com", "ana.personal@example.com"],
    });
  });

  const saveAccounts = (accounts: Account[]) =>
    writeFileSync(join(home, ".agy-switch/accounts.json"), JSON.stringify({ version: 1, accounts }));
  const soon = () => ({ resetsAt: new Date(Date.now() + 3_600_000).toISOString(), recordedAt: new Date().toISOString() });

  test("no command but add reaches the network: current, list, pick, switch, ran-out and doctor stay local", async () => {
    agyUses("ana");
    for (const argv of [
      ["current", "--json"],
      ["list", "--json"],
      ["list"],
      ["pick", "--json"],
      ["pick", "--for", "image"],
      ["switch", "ben", "--json"],
      ["switch", "ana", "--both", "--json"],
      ["ran-out", "image", "--resets-in", "1h", "--json"],
      ["doctor", "--json"],
    ]) {
      await main(argv);
    }
    expect(network).not.toHaveBeenCalled();
  });

  test("the quota command is gone", async () => {
    await main(["quota", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(printed[0]).error.code).toBe("usage");
  });

  /** An agy usage reading: Gemini Models at `gemini`% on its 5h window, Claude and GPT models full. */
  const reading = (gemini: number, over: { checkedAt?: string; resetsAt?: string } = {}) => ({
    checkedAt: over.checkedAt ?? new Date().toISOString(),
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini 4 Neon", "Gemini 4 Hydrogen"],
        windows: [{ window: "5h", left: gemini, resetsAt: over.resetsAt ?? new Date(Date.now() + 3_600_000).toISOString() }],
      },
      { name: "Claude and GPT models", models: ["Claude Opus 5.5"], windows: [{ window: "5h", left: 100, resetsAt: null }] },
    ],
  });

  /**
   * A stand-in agy on PATH: `agy usage --json` logs what it ran with and prints
   * the given output, or fails with `stderr`.
   */
  const fakeAgy = (output: unknown, stderr?: string) => {
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    const log = join(home, "agy-calls.log");
    writeFileSync(join(home, "agy-out.json"), JSON.stringify(output));
    writeFileSync(
      join(bin, "agy"),
      [
        "#!/bin/sh",
        `printf '%s|%s|%s|%s\\n' "$*" "$HOME" "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" >> "${log}"`,
        stderr ? `echo '${stderr}' >&2; exit 1` : `cat "${join(home, "agy-out.json")}"`,
      ].join("\n"),
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}:${originalPath}`;
    return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  };
  const usageOutput = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.985, reset_time: "2099-12-20T23:34:14Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.4, reset_time: "2099-12-14T13:23:32Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [{ id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 }],
          },
        ],
      },
    },
  };

  test("usage reads the account T3 Code uses with agy usage, from a home of its own, and saves the reading", async () => {
    const calls = fakeAgy(usageOutput);
    await main(["usage", "--json"]);
    const out = JSON.parse(printed[0]);
    expect(out).toMatchObject({ email: "ana@example.com", app: "t3", cached: false });
    expect(out.groups.map((g: { name: string; left: number; models: string[] }) => [g.name, g.left, g.models])).toEqual([
      ["Gemini Models", 40, ["Gemini 4 Neon", "Gemini 4 Hydrogen"]],
      ["Claude and GPT models", 100, ["Claude Opus 5.5", "Claude Sonnet 5.5"]],
    ]);
    const [call] = calls();
    const [args, usageHome, forceFile, signIn] = call.split("|");
    expect(args).toBe("usage --json");
    expect(usageHome.startsWith(join(home, ".agy-switch", "usage-"))).toBe(true);
    expect(forceFile).toBe("1");
    expect(JSON.parse(call.slice(call.indexOf("{"))).token.refresh_token).toBe("rt-ana");
    expect(signIn).toBeTruthy();
    // The sign-in it ran with is gone afterwards.
    expect(existsSync(usageHome)).toBe(false);
    const saved = JSON.parse(readFileSync(join(home, ".agy-switch/accounts.json"), "utf8")).accounts[0];
    expect(saved.usage.groups[0].windows).toEqual([
      { window: "weekly", left: 99, resetsAt: "2099-12-20T23:34:14Z" },
      { window: "5h", left: 40, resetsAt: "2099-12-14T13:23:32Z" },
    ]);
    expect(network).not.toHaveBeenCalled();
  });

  test("usage reads each account no more than once every 5 minutes", async () => {
    const calls = fakeAgy(usageOutput);
    await main(["usage", "--json"]);
    await main(["usage", "--json"]);
    expect(calls()).toHaveLength(1);
    expect(JSON.parse(printed[1]).cached).toBe(true);

    saveAccounts([account("ana", { usage: reading(10, { checkedAt: new Date(Date.now() - 6 * 60_000).toISOString() }) })]);
    await main(["usage", "--json"]);
    expect(calls()).toHaveLength(2);
    expect(JSON.parse(printed[2])).toMatchObject({ cached: false, groups: [{ name: "Gemini Models", left: 40 }, {}] });
  });

  test("usage --cli reads the agy CLI's account, and refuses an app on an account that isn't saved", async () => {
    const calls = fakeAgy(usageOutput);
    agyUses("ben");
    await main(["usage", "--cli", "--json"]);
    expect(JSON.parse(printed[0])).toMatchObject({ email: "ben@example.com", app: "agy" });
    expect(calls()[0]).toContain('"refresh_token":"rt-ben"');

    agyUses("unsaved");
    await main(["usage", "--cli", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(printed[1]).error).toMatchObject({ code: "not_found" });
    expect(calls()).toHaveLength(1);
  });

  test("usage passes on what agy says when it can't read quota, and saves nothing", async () => {
    fakeAgy(null, "Please sign in to continue");
    await main(["usage", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(printed[0]).error.message).toBe("Google no longer accepts this account's sign-in. Sign in again with: agy-switch add");
    expect(JSON.parse(readFileSync(join(home, ".agy-switch/accounts.json"), "utf8")).accounts[0].usage).toBeUndefined();
  });

  test("pick ranks accounts not in use first, then by saved quota, an account never read counting as full, then least recently used", async () => {
    saveAccounts([
      account("ana", { lastUsedAt: "2026-12-01T00:00:00.000Z" }),
      account("ben", { lastUsedAt: "2026-12-10T00:00:00.000Z", usage: reading(30) }),
      account("dan", { lastUsedAt: "2026-12-05T00:00:00.000Z", usage: reading(80) }),
      account("eve", { lastUsedAt: "2026-12-11T00:00:00.000Z" }),
      account("fay", { lastUsedAt: "2026-12-12T00:00:00.000Z", usage: reading(0, { resetsAt: "2026-01-01T00:00:00.000Z" }) }),
      account("cleo", { grantedScopes: SCOPES.slice(0, 2) }),
    ]);
    await main(["pick", "--json"]);
    const out = JSON.parse(printed[0]);
    expect(out.rankedBy).toBe("not in use, then quota left from saved readings, then least recently used");
    // ana is in use by T3 Code, so it goes last; fay's empty window has reset, so it counts as full; cleo can't run agents.
    expect(out.candidates.map((c: { email: string; quota: { left: number } | null }) => [c.email, c.quota?.left ?? null])).toEqual([
      ["eve@example.com", null],
      ["fay@example.com", 100],
      ["dan@example.com", 80],
      ["ben@example.com", 30],
      ["ana@example.com", null],
    ]);
  });

  test("pick --for ranks by the model group a model is in, and fails on a name no reading has", async () => {
    const claudeLow = reading(90);
    claudeLow.groups[1].windows[0].left = 5;
    saveAccounts([account("ana"), account("ben", { usage: claudeLow }), account("dan", { usage: reading(50) })]);
    await main(["pick", "--for", "hydrogen", "--json"]);
    let out = JSON.parse(printed[0]);
    expect(out.rankedBy).toContain("quota left on Gemini Models");
    expect(out.candidates.map((c: { email: string }) => c.email)).toEqual(["ben@example.com", "dan@example.com", "ana@example.com"]);

    await main(["pick", "--for", "claude", "--json"]);
    out = JSON.parse(printed[1]);
    expect(out.candidates.map((c: { email: string }) => c.email)).toEqual(["dan@example.com", "ben@example.com", "ana@example.com"]);

    await main(["pick", "--for", "llama", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(printed[2]).error).toMatchObject({ code: "no_match", groups: ["Gemini Models", "Claude and GPT models"] });
  });

  test("ran-out image records the limit for the account in use, and pick --for image ranks it last", async () => {
    agyUses("ben");
    writeFileSync(t3File(), JSON.stringify({ token: { refresh_token: "rt-ben" } }));
    await main(["ran-out", "image", "--resets-in", "4h57m19.81s", "--json"]);
    const recorded = JSON.parse(printed[0]);
    expect(recorded).toMatchObject({ ranOut: "Image generation", account: "ben@example.com" });
    expect(Date.parse(recorded.resetsAt) - Date.now()).toBeWithin(17_830_000, 17_840_000);

    writeFileSync(t3File(), JSON.stringify({ token: { refresh_token: "rt-ana" } }));
    agyUses("ana");
    printed = [];
    await main(["pick", "--for", "image", "--json"]);
    const out = JSON.parse(printed[0]);
    expect(out.rankedBy).toBe("image generation not run out, then not in use, then quota left from saved readings, then least recently used");
    // ana is in use, but its image generation hasn't run out; ben's has.
    expect(out.candidates.map((c: { email: string; imageLimitResetsAt: string | null }) => [c.email, c.imageLimitResetsAt])).toEqual([
      ["ana@example.com", null],
      ["ben@example.com", recorded.resetsAt],
    ]);

    printed = [];
    await main(["pick", "--json"]);
    expect(JSON.parse(printed[0]).candidates.map((c: { email: string }) => c.email)).toEqual(["ben@example.com", "ana@example.com"]);
  });

  test("a recorded image limit stops counting once it resets", async () => {
    const past = { resetsAt: "2026-01-01T00:00:00.000Z", recordedAt: "2025-12-31T19:00:00.000Z" };
    saveAccounts([account("ben", { imageLimit: past }), account("dan", { imageLimit: soon() })]);
    await main(["pick", "--for", "image", "--json"]);
    expect(JSON.parse(printed[0]).candidates.map((c: { email: string; imageLimitResetsAt: string | null }) => [c.email, Boolean(c.imageLimitResetsAt)])).toEqual([
      ["ben@example.com", false],
      ["dan@example.com", true],
    ]);
  });

  test("list shows each account's last reading, when it was last used and a recorded image limit, and reads nothing", async () => {
    saveAccounts([account("ana", { lastUsedAt: "2026-12-01T00:00:00.000Z", imageLimit: soon(), usage: reading(40) }), account("ben")]);
    await main(["list", "--json"]);
    const [ana, ben] = JSON.parse(printed[0]);
    expect(ana).toMatchObject({ email: "ana@example.com", lastUsedAt: "2026-12-01T00:00:00.000Z", active: { t3: true, agy: false } });
    expect(ana.imageLimitResetsAt).toBeTruthy();
    expect(ana.quota).toMatchObject({ left: 40, limitedBy: "Gemini Models, 5h" });
    expect(ben).toMatchObject({ quota: null, lastUsedAt: null, imageLimitResetsAt: null });
  });

  test("ran-out records the account it's given, and asks for one when T3 Code and the agy CLI use different accounts", async () => {
    await main(["ran-out", "image", "ben", "--resets-in", "1h", "--json"]);
    expect(JSON.parse(printed[0]).account).toBe("ben@example.com");
    const accounts = JSON.parse(readFileSync(join(home, ".agy-switch/accounts.json"), "utf8")).accounts;
    expect(accounts.map((a: Account) => [a.email, Boolean(a.imageLimit)])).toEqual([
      ["ana@example.com", false],
      ["ben@example.com", true],
      ["cleo@example.com", false],
    ]);

    agyUses("unsaved");
    await main(["ran-out", "image", "--resets-in", "1h", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(printed[1]).error.message).toBe(
      "T3 Code uses ana@example.com and the agy CLI uses an account that isn't saved here. " +
        "Name the account whose image call failed, such as: agy-switch ran-out image ana@example.com --resets-in 4h57m19s",
    );
  });

  test("ran-out records only image generation, and needs the wait", async () => {
    await main(["ran-out", "claude", "--resets-in", "1h", "--json"]);
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(printed[0]).error.code).toBe("usage");
    await main(["ran-out", "image", "--resets-in", "soon", "--json"]);
    expect(JSON.parse(printed[1]).error.message).toBe("--resets-in takes the wait from the failed call, such as --resets-in 4h57m19s.");
  });

  test.skipIf(!macOS)("switch carries over the newest unexpired plugin OAuth keychain token and tracks refresh rotation", async () => {
    const jwtFor = (sub: string) => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.sig`;
    const figmaKey = "mcp-oauth:figma:https://mcp.figma.com/mcp";
    const subAna = "sub-ana-1";
    const subBen = "sub-ben-2";
    const subDan = "sub-dan-3";
    const scopeAna = userScopeForId(subAna);
    const scopeBen = userScopeForId(subBen);
    const scopeDan = userScopeForId(subDan);

    writeFileSync(
      join(home, ".agy-switch/accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          account("ana", { idToken: jwtFor(subAna) }),
          account("ben", { idToken: jwtFor(subBen) }),
          account("dan", { idToken: jwtFor(subDan) }),
        ],
      }),
    );

    const farFuture = new Date(Date.now() + 60 * 86_400_000).toISOString();
    const nearerFuture = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const expired = new Date(Date.now() - 86_400_000).toISOString();
    const newest = goKeyring({ token: { access_token: "at-newest", refresh_token: "rt-newest", expiry: farFuture } });
    const older = goKeyring({ token: { access_token: "at-older", refresh_token: "rt-older", expiry: nearerFuture } });
    const stale = goKeyring({ token: { access_token: "at-expired", refresh_token: "rt-expired", expiry: expired } });

    writeKeychain(PLUGIN_KEYCHAIN_SERVICE, `${scopeAna}/${figmaKey}`, newest);
    writeKeychain(PLUGIN_KEYCHAIN_SERVICE, `${scopeDan}/${figmaKey}`, older);
    writeKeychain(PLUGIN_KEYCHAIN_SERVICE, `${userScopeForId("expired-user")}/${figmaKey}`, stale);
    mkdirSync(antigravityConfigDir(), { recursive: true });

    // Default T3-only switch to ben: carries over ana's newest plugin token to ben's scope,
    // without touching the shared credential-user-scope file used by CLI/Antigravity apps.
    writeFileSync(credentialUserScopePath(), scopeAna);
    await main(["switch", "ben", "--json"]);
    expect(JSON.parse(printed[0])).toMatchObject({ switchedTo: "ben@example.com", target: "t3", carriedPlugins: ["figma"] });
    expect(readKeychain(PLUGIN_KEYCHAIN_SERVICE, `${scopeBen}/${figmaKey}`)).toBe(newest);
    expect(readFileSync(credentialUserScopePath(), "utf8")).toBe(scopeAna);

    // Switching with --cli updates the shared credential-user-scope file too.
    await main(["switch", "ben", "--cli", "--json"]);
    expect(JSON.parse(printed[1])).toMatchObject({ switchedTo: "ben@example.com", target: "agy" });
    expect(readFileSync(credentialUserScopePath(), "utf8")).toBe(scopeBen);

    // Switch back to ana when ana already has an equal token: no redundant carry-over.
    await main(["switch", "ana", "--target", "t3", "--json"]);
    expect(JSON.parse(printed[2]).carriedPlugins).toBeUndefined();

    // Simulate ben refreshing Figma to an even newer expiry; switching to ana now updates ana.
    const rotatedExpiry = new Date(Date.now() + 90 * 86_400_000).toISOString();
    const rotated = goKeyring({ token: { access_token: "at-rotated", refresh_token: "rt-rotated", expiry: rotatedExpiry } });
    writeKeychain(PLUGIN_KEYCHAIN_SERVICE, `${scopeBen}/${figmaKey}`, rotated);

    await main(["switch", "ana", "--both", "--json"]);
    expect(JSON.parse(printed[3])).toMatchObject({ switchedTo: "ana@example.com", target: "both", carriedPlugins: ["figma"] });
    expect(readKeychain(PLUGIN_KEYCHAIN_SERVICE, `${scopeAna}/${figmaKey}`)).toBe(rotated);
    expect(readFileSync(credentialUserScopePath(), "utf8")).toBe(scopeAna);

    // Switching to ben now must NOT overwrite ben's newer token with dan's older token.
    await main(["switch", "ben", "--json"]);
    expect(JSON.parse(printed[4]).carriedPlugins).toBeUndefined();
    expect(readKeychain(PLUGIN_KEYCHAIN_SERVICE, `${scopeBen}/${figmaKey}`)).toBe(rotated);
  });

  test.skipIf(!macOS)("switch never copies an expired plugin OAuth keychain token", async () => {
    const figmaKey = "mcp-oauth:figma:https://mcp.figma.com/mcp";
    const scopeAna = userScopeForId("sub-expired-ana");
    const scopeBen = userScopeForId("sub-expired-ben");
    writeFileSync(
      join(home, ".agy-switch/accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [account("ana", { googleUserId: "sub-expired-ana" }), account("ben", { googleUserId: "sub-expired-ben" })],
      }),
    );
    const expired = goKeyring({
      token: { access_token: "at-old", refresh_token: "rt-old", expiry: new Date(Date.now() - 3600_000).toISOString() },
    });
    writeKeychain(PLUGIN_KEYCHAIN_SERVICE, `${scopeAna}/${figmaKey}`, expired);

    await main(["switch", "ben", "--json"]);
    expect(JSON.parse(printed[0]).carriedPlugins).toBeUndefined();
    expect(readKeychain(PLUGIN_KEYCHAIN_SERVICE, `${scopeBen}/${figmaKey}`)).toBeNull();
  });

  test("switch carries over plugin OAuth tokens in plugin-secrets.json fallback and skips expired ones", async () => {
    const figmaKey = "mcp-oauth:figma:https://mcp.figma.com/mcp";
    const oldPluginKey = "mcp-oauth:oldapp:https://mcp.oldapp.example/mcp";
    const scopeAna = userScopeForId("file-ana");
    const scopeBen = userScopeForId("file-ben");
    writeFileSync(
      join(home, ".agy-switch/accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [account("ana", { googleUserId: "file-ana" }), account("ben", { googleUserId: "file-ben" })],
      }),
    );

    const validToken = { token: { access_token: "at-valid", refresh_token: "rt-valid", expiry: new Date(Date.now() + 86_400_000).toISOString() } };
    const expiredToken = { token: { access_token: "at-dead", refresh_token: "rt-dead", expiry: new Date(Date.now() - 86_400_000).toISOString() } };
    mkdirSync(antigravityConfigDir(), { recursive: true });
    writeFileSync(
      pluginSecretsPath(),
      JSON.stringify({
        [`${scopeAna}/${figmaKey}`]: validToken,
        [`${scopeAna}/${oldPluginKey}`]: expiredToken,
      }),
    );

    await main(["switch", "ben", "--target", "t3", "--json"]);
    expect(JSON.parse(printed[0])).toMatchObject({ switchedTo: "ben@example.com", carriedPlugins: ["figma"] });

    const saved = JSON.parse(readFileSync(pluginSecretsPath(), "utf8"));
    expect(saved[`${scopeBen}/${figmaKey}`]).toEqual(validToken);
    expect(saved[`${scopeBen}/${oldPluginKey}`]).toBeUndefined();
    expect(statSync(pluginSecretsPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(antigravityConfigDir()).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });
});
