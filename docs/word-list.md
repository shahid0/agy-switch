# Word list

The words agy-switch uses in its help, messages, JSON and docs. Check new text
against this page, and add a name here before you use it.

## Who is speaking

The tool talks to "you". It doesn't say "we" or "I". Errors start with
`agy-switch:` and say what happened, what to do next, and what's safe.

## Voice

Plain, exact, calm. Never cute, never alarmed, never salesy.

## Tone

| Moment | Tone | Example |
| :-- | :-- | :-- |
| Everyday | Plain and brief | Switched T3 Code from dev@example.com to ben@example.com. |
| Failure | Calm, with the next step and what's safe | Couldn't find T3 Code's Antigravity profile. Use Antigravity in T3 Code once, then try again. Nothing was changed. |
| Credentials | Exact about what's stored and where | Saved accounts and their sign-in tokens live in ~/.agy-switch/accounts.json |

## Terms

| Use | Avoid | Means |
| :-- | :-- | :-- |
| saved accounts | account store | The accounts in ~/.agy-switch/accounts.json |
| can run agents | ACP-eligible | The account's sign-in granted the aicode permission. JSON: `canRunAgents` |
| permission | grant | What a person approves at Google sign-in. Developer docs and JSON may say scope |
| T3 Code | T3 ACP, ACP provider, surface | The app. It runs Gemini through the agy CLI, with a sign-in of its own. Target `t3` is that sign-in |
| the agy CLI | surface | The `agy` command you run yourself, such as in a terminal. Its target name is `agy` |
| profile | instance, GEMINI_HOME | The folder T3 Code keeps for its Antigravity provider, under ~/.t3/userdata/providers/antigravity |
| keychain | keyring | The macOS keychain, where the agy CLI keeps its sign-in. Developer docs may name the item: `gemini`/`antigravity` |
| quota limit | bucket | A limit Google puts on a model group, over 5 hours or a week |
| quota left | score, headroom | Percent left on a limit |
| reading | snapshot, probe | What one `usage` run saw for an account. JSON: `usage`, `checkedAt` |
| model group | bucket | Models that share limits, named by Google, such as Claude and GPT models |
| image generation | images quota, image bucket | Making images, such as with generate_image. Its limit is recorded with ran-out |
| last used | | When agy-switch last switched an app to the account. JSON: `lastUsedAt` |
| sign in, sign-in | log in, authenticate, authorise | Approving an account in the browser |
| Antigravity server | harness | The agy_acp_server.par bundled with T3 Code. The env var keeps its name, AGY_SWITCH_HARNESS |
| in use | | The account an app uses now. JSON calls it `active` |

## Actions

| Label | Means | Not |
| :-- | :-- | :-- |
| switch | Make an app use an account | activate, use (an alias only) |
| add | Sign in and save an account | login |
| remove | Delete a saved account | delete, rm (an alias only) |
| pick | Rank accounts from saved readings. Never switches or reads quota | choose, best (an alias only) |
| usage | Read the quota of the account an app uses, with agy usage | probe, check |
| ran out | Record that image generation ran out on an account. Command: ran-out | exhausted, mark |

## Never name

| Use | Avoid |
| :-- | :-- |
| example.com addresses in docs, tests and examples | real people's accounts |

## Rules that must read the same everywhere

| Rule | The line |
| :-- | :-- |
| When to switch | Switch only when a run stops on a quota limit, then run it again. |
| Running sessions | Sessions already running keep the account they started with. When one refreshes its sign-in, within the hour, it writes that account back. |
| After a switch | Before each batch, check agy-switch current, and switch again if it changed back. |
| Reading quota | agy-switch reads quota only with agy usage, for the account an app uses now, at most every 5 minutes. |
| After an image call fails on quota | When an image call fails on quota, record it with agy-switch ran-out image --resets-in <wait>, then switch. |
| Fixing an account | Run agy-switch add and approve every permission. |
| Exit codes | 0 done, 1 something failed, 2 the command needs fixing. |

## Style

- English, US spelling.
- Sentence case. CLI table headers are uppercase, like other CLIs.
- No period on table cells and labels. Periods on full sentences.
- Digits for numbers. Contractions: yes. Exclamation marks: no.
- Commands in messages are written out in full, such as agy-switch add.
