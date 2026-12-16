<img src="assets/icon.svg" width="64" height="64" alt="">

# agy-switch

Switch the Google Antigravity account that T3 Code and the `agy` CLI use, with
one command. T3 Code and the agy CLI are switched separately; T3 Code is the
default. You can run it yourself or let an AI agent drive it.

Switching by hand means signing in again in a browser and copying token files
between folders. agy-switch keeps your accounts and switches with one command,
so an agent can keep working, overnight too, when a run stops on a quota limit.
It reads quota only the way T3 Code does: see [How quota is read](#how-quota-is-read).

agy-switch isn't affiliated with Google or T3 Code.

## Install

You need [Bun](https://bun.sh), and T3 Code with its Antigravity provider used
once.

```sh
git clone https://github.com/shahid0/agy-switch.git
cd agy-switch
ln -s "$PWD/bin/agy-switch.js" ~/.local/bin/agy-switch   # or any folder on your PATH
agy-switch doctor
```

## Quick start

```sh
agy-switch add                              # sign in with Google and save the account
agy-switch usage                            # quota of the account T3 Code uses
agy-switch list                             # saved accounts and their last quota reading
agy-switch pick                             # rank accounts from saved readings
agy-switch switch ben@example.com           # switch T3 Code (default)
agy-switch switch ben@example.com --cli     # switch the agy CLI
agy-switch switch ben@example.com --both    # switch both
```

## Commands

| Command | What it does |
| :-- | :-- |
| `current` | Shows which account T3 Code and the agy CLI use now |
| `list` | Lists saved accounts, their last quota reading, when each was last used, and which can run agents |
| `usage [--cli]` | Reads the quota of the account T3 Code uses (`--cli`: the agy CLI's) with `agy usage`, at most every 5 minutes |
| `pick [--for <model>] [--all]` | Ranks accounts from saved readings: not in use first, then quota left, then least recently used. Doesn't switch or read quota |
| `switch <account> [--cli \| --both \| --target t3\|cli\|agy\|both]` | Switches T3 Code by default. Add `--cli` for the agy CLI, or `--both` for both |
| `ran-out image [<account>] --resets-in <wait>` | Records that image generation ran out. Default: the account T3 Code and the agy CLI use |
| `add [--browser] [--timeout <seconds>]` | Signs in with Google and saves the account |
| `remove <account>` | Deletes a saved account |
| `doctor` | Checks your setup |
| `agent` | Prints the manual for AI agents |

`<account>` is an email, the start of one, a name, or a number from `list`. Add
`--json` to any command except `help` and `agent` for JSON output.

## Using it from an AI agent

`agy-switch agent` prints a manual written for agents, the same text as
[AGENTS.md](AGENTS.md). It covers when to switch, the JSON each command returns,
what each error code means, and what to tell the user. The short version:
switch only when a run stops on a quota limit, then run it again.

```sh
agy-switch usage --json                 # record the limit the run stopped on
agy-switch pick --json                  # rank the others from saved readings
agy-switch switch <email> --json        # move to the first
```

When an image call fails on quota, record it with
`agy-switch ran-out image --resets-in <wait>`, then switch. `<wait>` is the time
in the error, such as 4h57m19s. Until it resets, `pick --for image` ranks that
account last.

## How quota is read

The way T3 Code reads its Antigravity limits. `usage` runs the official
`agy usage --json` as the account an app uses now, from a home folder of its
own that holds only that account's sign-in, read from a file rather than the
keychain, and deleted afterwards. It reads each account at most every 5
minutes, and saves the reading. `list` and `pick` show those saved readings and
never read quota themselves; a limit past its reset time counts as full.

Earlier versions called Google's internal Antigravity quota endpoints
themselves, posing as the Antigravity app, for every saved account at once on
each `pick`, `list` and `quota`. An account was banned on 2026-12-14, most
likely for that. agy-switch no longer calls those endpoints, and it never reads
an account that isn't in use.

## Signing in

`add` prints a Google sign-in link. Open it in the browser profile of the
account you want to add, and approve every permission. `--browser` opens the
link in your default browser instead.

Sign-in runs through the Antigravity server that ships with T3 Code
(`agy_acp_server.par`), so agy-switch never sees your password and doesn't run
the sign-in exchange itself. If that file lives somewhere else, set
`AGY_SWITCH_HARNESS` to its path.

### Why some accounts can't run agents

Google grants the `aicode` permission only when you approve it at sign-in, and
Antigravity needs it to run agents. Accounts signed in through other tools often
lack it, and then fail in T3 Code. `list` shows which
accounts can run agents, and `switch` refuses the ones that can't before it
changes anything. To fix one, add it again with `agy-switch add`.

## Where things live

| What | Where |
| :-- | :-- |
| Saved accounts and their sign-in tokens | `~/.agy-switch/accounts.json`, readable only by you (mode 0600) |
| T3 Code sign-in, which its Gemini runs read | `~/.t3/userdata/providers/antigravity/*/antigravity-acp/antigravity-oauth-token`. On macOS, set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` on T3 Code's Antigravity provider in `~/.t3/userdata/settings.json` so it stays on this file instead of the shared keychain. Where T3 Code's old Antigravity server left an `acp_token.json` beside it, agy-switch keeps that in step too |
| agy CLI sign-in | On macOS, the keychain item `gemini` / `antigravity`, which the CLI reads first. Then `~/.gemini/antigravity-cli/antigravity-oauth-token`. While `~/.gemini/antigravity-unified-session` exists, which agy creates when you sign in with its newer unified sign-in, the CLI reads `antigravity-unified` and `antigravity-oauth-token-unified` instead. `switch --cli` writes both, because agy can go back to the original by itself |
| Remote MCP plugin sign-ins | On macOS, `antigravity.plugins` keychain items (scoped per Google account), plus `plugin-secrets.json` where used. `switch` carries over the newest unexpired token to the target account |

The first time agy-switch writes over a sign-in file, it keeps the old one beside
it with a `.bak` ending. The first time it writes over a keychain sign-in that
isn't one of your saved accounts, such as the agy CLI's own login, it keeps that
one in `~/.agy-switch/agy-cli-keychain.bak`, readable only by you. For the unified
sign-in, the copy is `agy-cli-keychain-unified.bak` and the item is
`antigravity-unified`. To put it back:

```sh
printf 'add-generic-password -U -s gemini -a antigravity -w %s\n' "$(cat ~/.agy-switch/agy-cli-keychain.bak)" | security -i
```

Like the agy CLI, agy-switch sends the sign-in to `security` on stdin, so it never
shows in the process list.

agy-switch connects to the network itself only in `add`, to sign in and learn
which Google account signed in. `usage` leaves the network to the agy CLI. `switch` copies the saved sign-in and never refreshes
it: the agy CLI renews an expired access token itself, on its own schedule.

## Exit codes

| Code | Meaning |
| :-: | :-- |
| 0 | Done |
| 1 | Something failed: network, sign-in or setup |
| 2 | The command needs fixing: an unknown account or flag, or an account that can't run agents |

## Development

```sh
bun install          # dev tools only; agy-switch has no runtime dependencies
bun test
bun run typecheck
```

Tests set `HOME` to a temporary folder with a keychain of its own, so they don't
touch your real accounts or your keychain. Each test that writes checks first
that agy-switch reads that keychain, and stops if it doesn't.

## License

MIT
