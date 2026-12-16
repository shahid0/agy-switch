import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";

/**
 * Paths resolve on access, never at import time, so an overridden HOME
 * (sandbox, test, other machine) is always honoured.
 */
export function home(): string {
  return process.env.HOME?.trim() || homedir();
}

/** A path with the home directory shown as ~, for messages. */
export const tildify = (path: string) => (path.startsWith(home()) ? `~${path.slice(home().length)}` : path);

/** This tool's own account store. Independent of any other Antigravity app. */
export const storeDir = () => join(home(), ".agy-switch");
export const storePath = () => join(storeDir(), "accounts.json");

/** The name of the agy CLI's token file, in whichever folder it keeps its data. */
const AGY_TOKEN_FILE = "antigravity-oauth-token";

/** The `agy` CLI's original token file. With AGY_CLI_FORCE_FILE_TOKEN_STORAGE set, agy reads this one and nothing else. */
const agyTokenPath = () => join(home(), ".gemini", "antigravity-cli", AGY_TOKEN_FILE);

/** The macOS keychain service the `agy` CLI keeps its sign-ins under. */
export const AGY_KEYCHAIN_SERVICE = "gemini";

/** agy leaves this empty file once you sign in with its unified sign-in, seen since 1.5.30. */
const agyUnifiedMarkerPath = () => join(home(), ".gemini", "antigravity-unified-session");

type AgySlot = {
  keychainAccount: string;
  tokenPath: string;
  /** The first keychain sign-in agy-switch wrote over that isn't a saved account, such as the agy CLI's own login. */
  keychainBackupPath: string;
};

const agySlot = (suffix: string): AgySlot => ({
  keychainAccount: `antigravity${suffix}`,
  tokenPath: `${agyTokenPath()}${suffix}`,
  keychainBackupPath: join(storeDir(), `agy-cli-keychain${suffix}.bak`),
});

/**
 * Where the `agy` CLI keeps its sign-in, the place it reads now first. Each is a
 * keychain item, which agy reads first on macOS, and a token file. While its
 * unified marker exists, agy reads a second place and ignores the original one,
 * even when the second is empty. It can remove the marker itself and go back to
 * the original. Tested 2026-12-16 with agy 1.5.32.
 */
export function agySlots(): [AgySlot, ...AgySlot[]] {
  const original = agySlot("");
  return existsSync(agyUnifiedMarkerPath()) ? [agySlot("-unified"), original] : [original];
}

/** The macOS keychain service where Antigravity stores user-scoped plugin OAuth tokens. */
export const PLUGIN_KEYCHAIN_SERVICE = "antigravity.plugins";

/**
 * Antigravity's config folder, matching Go's os.UserConfigDir() + "antigravity".
 * Holds credential-user-scope and (on non-macOS or keychain overflow) plugin-secrets.json.
 */
export function antigravityConfigDir(): string {
  if (process.platform === "darwin") return join(home(), "Library", "Application Support", "antigravity");
  if (process.platform === "win32") return join(process.env.APPDATA?.trim() || join(home(), "AppData", "Roaming"), "antigravity");
  return join(process.env.XDG_CONFIG_HOME?.trim() || join(home(), ".config"), "antigravity");
}

export const pluginSecretsPath = () => join(antigravityConfigDir(), "plugin-secrets.json");
export const credentialUserScopePath = () => join(antigravityConfigDir(), "credential-user-scope");

/** Where T3 Code keeps a profile for each Antigravity provider it has set up. */
export const t3AcpRoot = () => join(home(), ".t3", "userdata", "providers", "antigravity");

/** T3 Code's settings file, where Antigravity provider environment overrides live. */
export const t3SettingsPath = () => join(home(), ".t3", "userdata", "settings.json");

/**
 * T3 Code runs `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp`.
 * On macOS, agy keeps this sign-in in this folder's token file (instead of the
 * shared keychain) when AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 is set on the provider.
 */
export const t3AgyDir = (profile: string) => join(profile, "antigravity-acp");
export const t3AgyTokenPath = (agyDir: string) => join(agyDir, AGY_TOKEN_FILE);

/**
 * T3 Code's old Antigravity server kept its sign-in here. T3 Code still reads
 * it, before the token file, for the limits it shows.
 */
export const t3LegacyTokenPath = (agyDir: string) => join(agyDir, "acp_token.json");

/**
 * The bundled ACP harness T3 installs. It drives the Google PKCE flow and
 * writes the token itself, so login reuses it rather than reimplementing OAuth.
 */
export function harnessBinary(): string | null {
  const override = process.env.AGY_SWITCH_HARNESS?.trim();
  if (override && existsSync(override)) return override;

  const root = join(home(), ".t3", "tools", "antigravity-acp");
  if (!existsSync(root)) return null;

  for (const platform of readdirSync(root)) {
    const platformDir = join(root, platform);
    if (!platformDir.startsWith(root)) continue;
    const activePath = join(platformDir, "active.json");
    if (!existsSync(activePath)) continue;
    try {
      const { releaseId } = JSON.parse(readFileSync(activePath, "utf8")) as { releaseId?: string };
      if (!releaseId) continue;
      const bin = join(platformDir, "versions", releaseId, "agy_acp_server.par");
      if (existsSync(bin)) return bin;
    } catch {
      /* try the next platform */
    }
  }
  return null;
}
