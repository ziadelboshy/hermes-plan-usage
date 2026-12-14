# Plan Usage

A [Hermes Agent](https://github.com/NousResearch/hermes-agent) desktop plugin that puts your plan
usage in the status bar: every Claude, ChatGPT/Codex and Claude Code account Hermes can use, your Nous
Portal plan limits (or credits on older plans), and month-to-date API spend, in one row of chips.

| Chip | Source | Shows |
|---|---|---|
| **Nous** | your signed-in Nous Portal account, through Hermes | usage-window plans (Plus/Super/Ultra since Nov 2026): % used of the daily, weekly, monthly and large-model limits, plus the top-up balance when there is one. Older credit plans: total usable credits (subscription + top-up). A red dot when paid access is paused or every limit is used up with no credit fallback |
| **ChatGPT / Codex**, one per account | every `openai-codex` account in Hermes's credential pool | plan windows % used (5-hour, weekly; a Free plan's 30-day window shows as monthly) and reset times |
| **Claude**, one per account | every `anthropic` account in Hermes's credential pool | 5-hour session and weekly % used, reset times |
| **Claude Code**, one per login | the `claude-subscription-directsdk-experimental` provider plugin: each pooled login, or with no pool the one login its `claude_config_dir` setting selects (for example a Team seat) | 5-hour session and weekly % used, reset times |
| **API spend**, one per key | an optional Anthropic and/or OpenAI **Admin** key | month-to-date spend (the month in UTC; daily data, can lag a few hours) |

Hover a chip for details; click it to refresh (at most once every 30 seconds; the backend enforces
the same floor). Pool entries that are plain API keys (for example `ANTHROPIC_API_KEY` picked up
from the environment) have no plan windows, so they get no chip, but they still count when Plan
Usage works out the default and the fallback.

The Settings page also shows **30-day usage trends** from Hermes's own usage records: tokens, API
calls and the API-price estimate per day, by **Profile** (everything one profile used, on any
provider) or by **Provider** (one provider across every profile, next to its live plan gauges and
spend). See [Usage trends](#usage-trends).

## Install

Once the plugin is listed in the Hermes plugin catalog:

```bash
hermes plugins install plan-usage
```

Until then, install it from this repository:

```bash
hermes plugins install ziadelboshy/hermes-plan-usage
```

Then enable it (`hermes plugins enable plan-usage`) and restart Hermes so the gateway loads the
backend. Requires Hermes 0.23.0 or newer and the Hermes desktop app.

## Settings

Everything lives under **Settings → Plugins → Plan Usage** (in the redesigned 1.0 Settings:
**Settings → Advanced → Plugins › Plan Usage**). Right-clicking any Plan Usage chip opens it, and
so does the command palette's "Plan Usage: settings". The status bar belongs to the app, not to a
profile, so the page is saved once for every Hermes profile (in the root Hermes home); the star
(default account) still reorders the active profile's credential pool:

- Switch each section (Nous, ChatGPT / Codex, Claude, API spend) on or off.
- Switch each account and each Admin key on or off, and give it a display name ("Work", "Personal").
  Without one, an account shows Hermes's pool label: the one you chose
  (`hermes auth add anthropic --label "Work"`), or the one Hermes gave it when it found the
  account itself, which is usually the account email, or the variable name (`ANTHROPIC_API_KEY`)
  for a key from the environment. Generic labels (`claude_code`, `hermes_pkce`, `device_code`, ...)
  show as "Claude 1", "ChatGPT 2", and so on.
- **Claude Code (subscription)** appears when the `claude-subscription-directsdk-experimental` provider
  plugin is installed and enabled. Without a pool it is one row, the login the provider uses (its
  `claude_config_dir` setting), with no star: it is not a fallback for the `anthropic` accounts, and
  Hermes uses it only in chats on that provider. Logins added with
  `hermes auth add claude-subscription-directsdk-experimental --label "Name"` show one chip each.
- **☆ / ★ Default**: the starred account is the one Hermes tries first. Clicking the star moves
  that account to the top of Hermes's credential pool, the same thing
  `hermes auth priority <provider> <account> 0` does. With the default `fill_first` strategy
  Hermes moves to the next account only when the first one runs out. Hermes has its own ordering
  rules (for `anthropic` it keeps accounts added with `hermes auth add` ahead of ones it found
  itself); when a rule puts the account back, the page says so instead of reporting success.
- Poll interval: 60 to 600 seconds (default 120).

**Settings → Plugins → Plan Usage → Agent settings** (the form Hermes builds from `plugin.yaml`)
holds the two optional secrets:

- `ANTHROPIC_ADMIN_KEY`: an Anthropic Admin key (`sk-ant-admin…`, from an Anthropic organization).
- `OPENAI_ADMIN_KEY`: an OpenAI Admin key (`sk-admin…`, organization owner).

Hermes stores them through its own credential route; the plugin reads them back through Hermes and
never shows them. A normal API key cannot read spend.

**Warnings.** When the default account is out and Hermes is on a fallback, a notification says so
and when the default comes back; when every account is out, another says that. Optional
(Settings -> Plugins -> Plan Usage -> *Almost-out warnings*, off by default, since the chips already
show it): when the default account reaches 90% of a limit, a notification names the account Hermes
will move to, or says there is none. Each warning shows once per limit window, even though Hermes
recomputes the reset time slightly differently on each fetch (when Hermes reports no reset time, at
most once per UTC day). They only warn; Hermes switches accounts on its own.

**Adding and removing accounts** stays with Hermes:

```bash
hermes auth add anthropic --label "Work"     # or openai-codex
hermes auth list
hermes auth remove anthropic "Work"          # index, entry id or exact label
```

## Usage trends

The top of the Settings page shows the last 30 days, one bar per local calendar day:

- **Profile**: everything that profile used, on any provider, split by provider and model.
- **Provider**: one provider summed over every profile, split by profile and model, next to that
  provider's live data from the chips (plan windows of this profile's accounts, Nous limits or
  credits, or organisation month-to-date spend from an Admin key). Plan percentages and token
  counts are never mixed in one figure.

The numbers come from each profile's session database, the same records `hermes insights` uses, read
only while the Settings page asks for them (cached for 5 minutes; the refresh button skips the cache
at most once every 30 seconds). They include background tasks (context compression, titles, vision).
Usage counts on the local day each chat started: a chat that runs for several days shows all its usage
on its first day, and chats started before the window are not included. The cost figure is Hermes's
stored API-price estimate; usage covered by a subscription shows as "included in plan" and usage
Hermes could not price shows as "not priced". Up to 12 profiles are read, within about 4 seconds;
small models are grouped as "other" when there are very many. Needs Hermes 0.23.3 or newer for this
section (the chips work from 0.23.0).

## Disclosure

**Network calls made by the plugin's own code**

- `https://api.anthropic.com/v1/organizations/cost_report`, only when `ANTHROPIC_ADMIN_KEY` is set
  and both the API spend section and that key are switched on. Sends the Admin key (`x-api-key`)
  and reads this month's (UTC) daily cost buckets. At most once every 30 minutes, or on a click
  (at most once every 30 seconds).
- `https://api.openai.com/v1/organization/costs`, the same for `OPENAI_ADMIN_KEY`
  (`Authorization: Bearer`).
- Redirects are refused, so a key is never re-sent to another URL.

**Requests the plugin asks Hermes to make** (Hermes holds the credential and makes the request)

- Nous Portal credits and status lines: `agent.account_usage.build_credits_view`, at most once every 5 minutes
  (2 minutes after a failure).
  Usage-window gauges come from `model.options` (`plan_usage`), like the other plan windows.
  Hermes calls your Nous Portal (`portal.nousresearch.com` by default) with its own sign-in.
- Usage windows: the desktop half calls the gateway's `model.options` RPC once per poll, the same
  call the model picker makes. It returns Hermes's cached per-account usage. Hermes may refresh that
  cache in the background from the Anthropic and ChatGPT usage endpoints, as it does when you open
  the model picker. Each call also starts Hermes's own background pricing warm-up, so on a Nous
  usage-window plan Hermes may read your Portal account about once per poll (it caches it for 60 s),
  and it may probe a configured custom endpoint. The plugin never receives a subscription token.
  Polling is capped at 10 minutes because Hermes stops showing usage older than 15 minutes.

**What it reads**

- Hermes's credential-pool metadata through the public `agent.credential_pool` API: entry ids,
  sources, labels, auth type, status and order. The plugin's code never touches a token field (a
  test enforces this). Reading the pool is `load_pool()`, which is Hermes's own code: it can seed
  or refresh rows and write Hermes's auth store, as it does for any caller.
- Whether the `claude-subscription-directsdk-experimental` provider is registered, through Hermes's
  public `providers.get_provider_profile`. Its usage windows come from `model.options` like the others.
- Its two declared secrets, through `agent.secret_scope.get_secret`. It never opens `.env`,
  `auth.json` or any other credential file, and never reads `os.environ` for secrets.
- Its own settings file.
- For the usage trends, only while the Settings page asks (`GET /usage`): every profile's session
  database (`<profile>/state.db`), through Hermes's public read-only reader
  (`persistence_assembly.open_persistence_reader`). This includes profiles that did not enable
  Plan Usage. It lists `<root HERMES_HOME>/profiles/` (up to 12 live profiles) and reads each
  profile's `config.yaml` for its storage setting. From the database it reads per-model usage rows
  and session rows started in the last 30 days: start and end time, chat surface, model, provider
  and its endpoint URL, token, call and message counts, and cost fields; plus a schema check (one
  index and the sessions columns). The endpoint URL, chat surface and session ids are read but never
  returned. It never reads message content, titles, prompts or tool payloads.

**What it writes**

- `<root HERMES_HOME>/plugin-data/plan-usage/settings.json`: section and account switches, display
  names, poll interval, the almost-out warning switch. One file shared by every profile (resolved
  with the public `hermes_constants.get_default_hermes_root`). No secrets.
- Desktop plugin storage (`hermes.plugin.plan-usage.*`): the ids of warnings already shown.
- Only when you click the star: the credential-pool order, through Hermes's
  `CredentialPool.move_entry` (Hermes writes the order to the auth store that owns the accounts).
  In a named profile that borrows the root profile's accounts (it has none of its own), the star
  reorders those shared accounts, so the new order also applies to the root profile and every
  other profile that borrows them.
- Never to a session database. The reader opens it read-only (`mode=ro`); SQLite may create the
  usual `state.db-wal` / `state.db-shm` files beside a database no Hermes process has open, but the
  database file itself is never modified. Usage trends are kept in memory only, not stored.

**What it does not do**: no telemetry or usage reporting, no subprocesses or shell commands, no
tools, hooks or per-turn cost, no self-updating. Fetches run in short-lived background threads that
start only when the status bar polls; nothing runs between polls. Usage trends are read only while
the Settings page is open, inside that request, with no timer or background thread. Key values and
tokens are never sent to the desktop, logged or stored by the plugin. The usage route returns only
profile names, status codes, days and per-model counts and costs: no paths, endpoint URLs, session
ids, titles or error text.

## How it differs from other usage plugins in the catalog

- **provider-usage**: per-provider quota and balance chips with a popover, for many providers.
  Per its catalog entry it resolves provider credentials itself (Hermes helpers and profile
  secrets, else the profile's `.env` and vendor CLI login files) and calls each provider's usage
  endpoint. Plan Usage's code opens no credential file and calls no usage endpoint: windows
  come from Hermes's own cache. It adds a named chip per pooled account with a default star and
  fallback warnings, and Admin-key organization spend.
- **billing**: a Nous Portal widget (credits and plan-usage percentage). Plan Usage shows the same
  Nous figures next to the Claude, ChatGPT and API-spend chips; if Nous is all you need, billing is
  the smaller plugin.
- **model-usage**: ring gauges for Claude and Codex (chat context, 5-hour, weekly). Plan Usage adds
  Nous Portal credits, Admin-key API spend, and a named chip per pooled account.
- **model-usage-status**: Claude and Codex windows from the vendor CLIs, macOS only. Plan Usage
  spawns nothing, reads no CLI login, and is not tied to one OS.
- **ai-usage-tracker** and **limits-monitor**: quota windows for many providers in a page or pane.
  Plan Usage stays in the status bar and adds what they do not show: month-to-date API spend from
  the Anthropic and OpenAI organization cost reports, Nous Portal plan limits or credits next to your
  subscriptions, and per-account names, a default star and fallback warnings for Hermes's
  credential pool.

## Known issues

- **Claude at 1% can show as 100%.** Hermes core reads Anthropic's `utilization` as a 0–1 fraction,
  so exactly 1% used shows as 100% and can trigger a warning. Plan Usage shows what Hermes reports.
  Upstream issue
  [NousResearch/hermes-agent#145660](https://github.com/NousResearch/hermes-agent/issues/145660)
  (open; fix PRs #139916 and #145663 are open).
- Hermes reports usage per account, not per credential, and labels each account with its pool
  label. Plan Usage matches the two by label in pool order, so several credentials of one ChatGPT
  account show as one chip, and two different accounts with the same label show in pool order.
  Give each account its own label (`--label`) to keep them apart.
- An account whose limits Hermes has not fetched yet shows as `Name …` for a few seconds; the bar
  re-asks every few seconds while anything is still loading.
- A Claude Code login that is signed out shows as signed out only with a Hermes core that reports
  it (newer than v1.0.0); on v1.0.0 it shows "no usage data yet".
- Names and switches for accounts Hermes found itself are keyed by where Hermes found them
  (`claude_code`, `hermes_pkce`, `env:NAME`), because Hermes gives those rows a new id on each load
  in a named profile. Logging into a different account through the same route keeps the old name.
- The backend reloads only when the Hermes gateway restarts; the desktop half reloads with a
  desktop plugin rescan or an app restart.

## Development

```text
plugin.yaml               manifest; config_schema declares the two optional secrets
__init__.py               register(): a no-op, the plugin has no tools or hooks
dashboard/plugin_api.py   backend routes under /api/plugins/plan-usage/* (status, config, default, usage)
dashboard/manifest.json   backend manifest
desktop/plugin.js         desktop half: status-bar chips, Settings → Plugins page with usage trends, palette commands
tests/                    offline pytest suite; tests/js/ has node:test tests for the desktop half
```

The tests are offline (no network, no real credentials, no real Hermes home; Hermes core modules
are faked) and need only `pytest` (plus Node 20.6+ for the JS tests):

```bash
python -m pytest -q
node --import ./tests/js/register.mjs --test tests/js/warnings.test.mjs tests/js/profile.test.mjs tests/js/nous.test.mjs tests/js/chips.test.mjs tests/js/usage.test.mjs tests/js/styles.test.mjs   # Node 20.6+
```

They also pass with a Hermes checkout on `PYTHONPATH`; set `HERMES_CORE_PATH` to a Hermes checkout to
also run the usage test against Hermes's real store code. Validate the package the way the catalog
does:

```bash
hermes plugins validate .
```

## License

MIT, see [LICENSE](LICENSE). Copyright (c) 2026 Ziad Osama El-Boshy.
