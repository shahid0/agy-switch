# agy-switch for AI agents

agy-switch switches the Google Antigravity account that T3 Code and the `agy`
CLI use. T3 Code and the agy CLI are switched separately, and T3 Code is the
default.
It's there so you can keep working without the user, overnight too, when a run
stops on a quota limit.

agy-switch reads quota only the way T3 Code does: the official `agy usage`,
for the one account an app uses now, at most every 5 minutes per account.
Earlier versions read every account's quota from Google's internal Antigravity
endpoints themselves, posing as the Antigravity app, on each `pick`, all at
once, and an account was banned on 2026-12-14, most likely for it. Don't read
quota any other way: no scripts against those endpoints, no switching through
accounts to read each one, no loops that start agy runs only to see whether an
account still works.

## When to switch

Switch only when a run stops on a quota limit, then run it again.

You can switch in the middle of a batch too. Sessions already running keep the
account they started with. When one refreshes its sign-in, within the hour, it
writes that account back. Before each batch, check agy-switch current, and
switch again if it changed back.

1. Before a batch of runs, check which account is in use and what it has
   left: `agy-switch usage --json` (`--cli` for agy CLI runs).
2. If a run stops on a quota limit, don't start the next one. Run
   `agy-switch usage --json` to record the limit it stopped on, then
   `agy-switch pick --json` (`--for image` when an image call failed), switch
   to the first candidate (see Switch), and run the stopped run again. When an
   image call fails on quota, record it with
   `agy-switch ran-out image --resets-in <wait>` before you pick.
3. If the run stops on a quota limit again on the new account, stop and tell
   the user. Don't cycle through every account.
4. In your next message or report, say which account is in use now and what it
   replaced.

## Commands

Add `--json` to any command except `help` and `agent`. When the output isn't a
terminal, the JSON comes on one line.

| To | Run |
| :-- | :-- |
| See which account each app uses | `agy-switch current --json` |
| See the quota of the account T3 Code uses | `agy-switch usage --json` |
| See the quota of the account the agy CLI uses | `agy-switch usage --cli --json` |
| Find the account to switch to | `agy-switch pick --json` |
| Find the account to switch to for one kind of run | `agy-switch pick --for hydrogen --json` |
| Find the account to switch to after an image call failed | `agy-switch pick --for image --json` |
| Switch T3 Code (default) | `agy-switch switch <email> --json` |
| Switch the agy CLI | `agy-switch switch <email> --cli --json` |
| Switch both T3 Code and the agy CLI | `agy-switch switch <email> --both --json` |
| Record that image generation ran out | `agy-switch ran-out image --resets-in <wait> --json` |
| List saved accounts with their last quota reading | `agy-switch list --json` |

An account can also be given as the start of its email, its name, or its number
in `list`. Prefer the full email: it can't match two accounts.

## Which account is in use?

```sh
$ agy-switch current --json
{"t3": "dev@example.com", "agy": "dev@example.com"}
```

`t3` is the account T3 Code's Gemini runs use. `agy` is the account the agy CLI
uses when you run it yourself, such as in a terminal. `null` means there's no
sign-in, or one that isn't a saved account.

## How much quota is left?

```sh
$ agy-switch usage --json
{
  "email": "dev@example.com",
  "app": "t3",
  "checkedAt": "2026-12-14T08:40:08.869Z",
  "cached": false,
  "groups": [
    {
      "name": "Gemini Models",
      "models": ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen"],
      "left": 93,
      "windows": [
        {"window": "weekly", "left": 98, "resetsAt": "2026-12-20T23:34:14Z"},
        {"window": "5h", "left": 93, "resetsAt": "2026-12-14T13:23:32Z"}
      ]
    }
  ]
}
```

- `usage` reads only the account T3 Code uses, or with `--cli` the account
  the agy CLI uses. It runs the official `agy usage --json` as that account,
  the way T3 Code reads its limits, and saves the reading.
- It reads each account at most every 5 minutes. Within that, it returns the
  saved reading with `cached: true`.
- To read another account, it has to be in use. Don't switch only to read it.

## Which account to switch to?

```sh
$ agy-switch pick --json
{
  "rankedBy": "not in use, then quota left from saved readings, then least recently used",
  "candidates": [
    {
      "email": "ben@example.com",
      "name": "Ben",
      "active": {"t3": false, "agy": false},
      "quota": {"left": 80, "limitedBy": "Gemini Models, 5h", "resetsAt": "2026-12-14T13:23:32Z", "checkedAt": "2026-12-14T06:10:00.000Z"},
      "imageLimitResetsAt": null,
      "lastUsedAt": "2026-11-07T09:00:00.000Z"
    }
  ],
  "next": "agy-switch switch <email> --json"
}
```

- `pick` ranks from saved readings only, best first. It never switches and
  never reads quota.
- Accounts not in use come first. Then the most quota left, from each
  account's last `usage` reading: a limit past its reset time counts as full,
  and an account never read (`quota: null`) counts as full. Then the one
  switched to longest ago.
- `--for <model>` ranks by one model group, found by group name or by the
  models `usage` listed in it: `--for hydrogen`, `--for neon`, `--for claude`.
  `--for image` ranks by Gemini Models and puts accounts whose image
  generation ran out last, until `imageLimitResetsAt`.
- A reading is as old as `checkedAt`. Runs since then have used more.
- It leaves out accounts that can't run agents. `--all` includes them.

Choose by what the user said first, such as an account or a model they named.
Then the order `pick` gives.

## When image generation runs out

Image generation has a limit of its own. An image call that fails on it
returns `429 RESOURCE_EXHAUSTED`.

When an image call fails on quota, record it with
`agy-switch ran-out image --resets-in <wait>`, then switch. `<wait>` is the
error's `quotaResetDelay`, or the time in "Your quota will reset after
4h57m19s". Run it before you switch: it records the account T3 Code and the agy
CLI use, or the account you name after `image`. When they use different
accounts, it asks you to name the one whose image call failed.

```sh
$ agy-switch ran-out image --resets-in 4h57m19s --json
{
  "ranOut": "Image generation",
  "account": "dev@example.com",
  "resetsAt": "2026-11-13T13:10:35.000Z",
  "next": "agy-switch pick --for image --json"
}
```

Until it resets, `pick --for image` ranks that account last, with
`imageLimitResetsAt` set. Then run only the missing images again.

## Switch

```sh
$ agy-switch switch ben@example.com --json
{
  "switchedTo": "ben@example.com",
  "target": "t3",
  "previous": {"t3": "dev@example.com"},
  "note": "Sessions already running keep the account they started with. When one refreshes its sign-in, within the hour, it writes that account back. Before each batch, check agy-switch current, and switch again if it changed back."
}
```

- The default target is `t3`: T3 Code only, leaving the agy CLI and other
  Antigravity apps untouched. Pass `--cli` (or `--target cli` / `--target agy`)
  to switch only the agy CLI, or `--both` (or `--target both`) to switch both.
- On macOS, T3 Code's Antigravity provider needs
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` in `~/.t3/userdata/settings.json` so it
  reads its own sign-in file instead of the shared macOS keychain. Without it,
  `switch` returns `t3IsolationWarning` and `doctor` fails the `t3-isolation`
  check.
- `switch` refuses an account that can't run agents in T3 Code before it writes
  anything.
- `switch` also carries over the newest unexpired remote MCP plugin sign-ins
  (such as Figma under `antigravity.plugins`) to the target account's scope,
  without overwriting a newer valid token already on the target or copying
  expired ones. When any are carried over, `--json` includes `carriedPlugins`.
  The shared `credential-user-scope` file is only updated when switching the
  agy CLI (`--cli` or `--both`).

Then tell the user which account is now in use, which app changed and what it
used before (`previous`), and the note.

## Accounts that can't run agents

Google grants the `aicode` permission only at sign-in, and Antigravity needs it
to run agents. T3 Code can't use an account signed in without it. `list` and `pick --all` show `canRunAgents: false` and
`missingScopes: ["aicode"]`.

Only `agy-switch add` fixes this: the user signs in again in a browser and
approves every permission. No command can do that for them, so tell the user
instead of retrying.

## Errors

With `--json`, a failure prints `{"error": {"code": "…", "message": "…"}}` on
stdout. Without it, the message goes to stderr.

| Exit | `code` | What to do |
| :-: | :-- | :-- |
| 2 | `ambiguous` | `candidates` lists the matches. Ask the user which one they mean |
| 2 | `not_found` | Run `list` and check the account. From `usage`: the app doesn't use a saved account |
| 2 | `cannot_run_agents` | Tell the user the account needs `agy-switch add`. Don't quietly pick another one |
| 2 | `no_match` | `--for` matched no model group in the saved readings. `groups` lists them |
| 2 | `usage`, `no_accounts`, `none_can_run_agents` | Fix the command, or tell the user to add an account |
| 1 | `failed`, `no_t3_signin`, `missing_permission` | Report the message. Don't retry blindly |

Quote the message to the user. Never get around an error by switching to a
different account without saying so.

## Don't assume

- **That a switch stays.** Sessions already running keep the account they
  started with. When one refreshes its sign-in, within the hour, it writes that
  account back, and sessions started after that use it again. The agy CLI does
  this, and no switch can prevent it. Before each batch, check agy-switch
  current, and switch again if it changed back.
- **That T3 Code and the agy CLI share a sign-in.** T3 Code's Gemini runs read
  a sign-in file in its own profile (when `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`
  is set on macOS), not the agy CLI's keychain. For T3 Code runs, check `t3` in
  `agy-switch current` and switch with `agy-switch switch <email>`. For
  terminal `agy` CLI runs, check `agy` and switch with `--cli`.
- **That every account can run agents.** Check `canRunAgents`.
- **That a reading is current.** `pick` and `list` show each account's last
  `usage` reading, taken while it was in use. A run that stops on a quota
  limit is the surest signal. Don't add a check of your own.
- **That editing the files works the same.** Use the commands. The account file
  is written atomically, and a hand edit skips every check. On macOS the agy CLI
  reads its keychain item before its file, so editing the file alone changes
  nothing.

## Files

| What | Where |
| :-- | :-- |
| Saved accounts | `~/.agy-switch/accounts.json`, mode 0600 |
| T3 Code sign-in, which its Gemini runs read | `~/.t3/userdata/providers/antigravity/*/antigravity-acp/antigravity-oauth-token`. Where T3 Code's old Antigravity server left an `acp_token.json` beside it, agy-switch keeps that in step too |
| agy CLI sign-in | On macOS, the keychain item `gemini`/`antigravity`, read first. Then `~/.gemini/antigravity-cli/antigravity-oauth-token`. While `~/.gemini/antigravity-unified-session` exists, which agy creates when you sign in with its newer unified sign-in, the CLI reads `antigravity-unified` and `antigravity-oauth-token-unified` instead. `switch --cli` writes both, because agy can go back to the original by itself |
| The first agy CLI sign-in agy-switch wrote over that isn't a saved account, such as the CLI's own login | `~/.agy-switch/agy-cli-keychain.bak`, or `agy-cli-keychain-unified.bak` for the unified sign-in, mode 0600 |
| What `add` signs in with | The Antigravity server bundled with T3 Code, or the file in `AGY_SWITCH_HARNESS` |
