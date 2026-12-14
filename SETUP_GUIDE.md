# Notion Automation Setup Guide

This guide configures Notion automation:

`status change → local bridge picks ticket → intake writes handoff markdown → attach @notion-handoff.md in Cursor`

**For AI agents:** start with `AGENTS.md` (runbook with user checkpoints). This file is the detailed reference.

---

## Overview: what you configure vs what is automated

| You configure once | Toolkit automates after that |
|--------------------|------------------------------|
| `.notion.local` in your target repo | Poll Notion for matching tickets |
| Notion integration + database sharing | Fetch title, body, comments, attachments |
| Agent rules file (one copy) | Prepare git branch / worktree |
| (Optional) GitLab token for done-flow | Write `notion-handoff.md` handoff files |

There is no `.env` file. Configuration lives in **`.notion.local`** at the root of each target git workspace.

---

## Prerequisites

| Requirement | Notes |
|-------------|-------|
| **Node.js 18+** | `node --version` — no `npm install` needed in toolkit |
| **git** | Target workspace must be a git repository |
| **npm** | Used once to `npm link` the CLI |
| **Notion internal integration** | Token + database shared with integration |
| **cursor-agent** (optional) | Only for auto-dispatch or `notion-mcp-handoff.sh` |
| **fzf** (optional) | Arrow-key picker for `notion-auto tickets --checkout` |
| **GitLab token** (optional) | Only for `notion-auto done` (push + MR; auto-merge stays off) |

---

## 1) Install toolkit CLI

One-time per machine:

```bash
cd /path/to/notion-automation-toolkit
npm config set prefix "$HOME/.local" --location=user
npm link
```

If `notion-auto` is not found:

```bash
grep -q 'HOME/.local/bin' ~/.bashrc || echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
```

Verify:

```bash
notion-auto --help
```

---

## 2) Initialize target workspace

```bash
notion-auto init --workspace /path/to/your/repo
```

This creates `.notion/` directories and appends local-only ignores to `.git/info/exclude`:

- `.notion/`
- `.notion.local`
- `notion-handoff.md`

Handoff and config files never get committed to the product repo.

---

## 3) Configure Notion side (required)

### 3.1 Create integration token

In Notion:

1. **Settings → Connections → Develop or manage integrations**
2. Create an **internal** integration
3. Copy the token — format is `ntn_...` (current) or legacy `secret_...`

Store the token in `.notion.local` as `NOTION_API_TOKEN`. Never commit it.

### 3.2 Share the ticket database with integration

Open your ticket database → **Share** → add your integration by name.

Without this step, API calls return `404` or `403` even with a valid token.

### 3.3 Confirm database properties

Open the database and note exact property **names** and **option text**:

| Concept | Config key | Typical value | Must match |
|---------|------------|---------------|------------|
| Status column | `NOTION_STATUS_PROPERTY` | `Status` | Exact property name |
| Trigger value | `NOTION_TRIGGER_STATUS` | `In progress` | Exact option text (case-sensitive) |
| Extra triggers (optional) | `NOTION_EXTRA_STATUS_TRIGGERS` | `Support Status=In Progress` | `Property=Status` pairs separated by `;` |
| Assignee column | `NOTION_ASSIGNEE_PROPERTY` | `Assignee` or `Assigned To` | Exact property name, type **People** |
| Ticket type (optional) | `NOTION_AGENT_SECTION_PROPERTY` | `Type` | Used for branch prefix rules |

**Important:** `"In progress"`, `"In Progress"`, and `"AI work in progress"` are different values. Copy the exact label from Notion.

### 3.4 Get assignee user IDs

`NOTION_ASSIGNEE_IDS` restricts which assignees trigger automation. Use one of:

**Option A — Notion MCP in Cursor (easiest)**

1. Ensure Notion MCP is connected in Cursor.
2. Run tool `notion-get-users`.
3. Copy the `id` field (UUID) for each allowed user.

**Option B — Notion API**

```bash
curl -s https://api.notion.com/v1/users \
  -H "Authorization: Bearer $NOTION_API_TOKEN" \
  -H "Notion-Version: 2022-06-28" | jq '.results[] | {id, name: .name}'
```

**Option C — From a known page**

If you have a ticket page ID, fetch it and read the people property:

```bash
curl -s "https://api.notion.com/v1/pages/<page-id>" \
  -H "Authorization: Bearer $NOTION_API_TOKEN" \
  -H "Notion-Version: 2022-06-28" | jq '.properties["Assigned To"]'
```

Use comma-separated IDs for multiple users: `uuid1,uuid2`.

---

## Finding Notion IDs

### Database ID

From a Notion database URL:

```text
https://www.notion.so/workspace/3179b38927048025b4a1e1f8679add98?v=...
                              └──────── 32-char hex ────────┘
```

Use with hyphens: `3179b389-2704-8025-8b4a-e1f8679add98`.

From API (lists databases the integration can access):

```bash
curl -s https://api.notion.com/v1/search \
  -H "Authorization: Bearer $NOTION_API_TOKEN" \
  -H "Notion-Version: 2022-06-28" \
  -d '{"query": "your database name", "filter": {"value": "database", "property": "object"}}' \
  | jq '.results[] | {id, title: .title[0].plain_text}'
```

### Data source ID (multi-source databases only)

Newer Notion databases can contain multiple data sources. If bridge logs:

```text
multiple data sources are not supported
```

Add to `.notion.local`:

```bash
NOTION_DATA_SOURCE_ID="e519..."    # UUID only, no collection:// prefix
NOTION_API_VERSION="2025-09-03"
```

Find it via Notion MCP `notion-fetch` on the database URL — look for `data-source-url` or collection ID in the response. Or ask your Notion admin.

### Page ID (for manual intake testing)

From ticket URL:

```text
https://www.notion.so/workspace/Ticket-Title-abc123def4567890abcdef12345678
                                              └────── 32-char page id ──────┘
```

Format with hyphens: `abc123de-f456-7890-abcd-ef1234567890`.

---

## 4) Create workspace config (`.notion.local`)

```bash
cp /path/to/notion-automation-toolkit/.notion.local.example /path/to/your/repo/.notion.local
```

Edit `/path/to/your/repo/.notion.local`.

### Required keys

| Key | Description |
|-----|-------------|
| `NOTION_API_TOKEN` | Integration token (`ntn_...` or `secret_...`) |
| `NOTION_DATABASE_ID` | Ticket database UUID |
| `NOTION_TRIGGER_STATUS` | Exact status option that triggers intake |
| `NOTION_STATUS_PROPERTY` | Status property name (default `Status`) |
| `NOTION_EXTRA_STATUS_TRIGGERS` | Optional extra triggers on other status properties, e.g. `Support Status=In Progress` (`;`-separated). Any trigger property can start intake; a ticket already in a trigger status on one property does not dispatch again when another trigger property follows. Done/port/merge sync still write `NOTION_STATUS_PROPERTY` |
| `NOTION_ASSIGNEE_PROPERTY` | People property name |
| `NOTION_ASSIGNEE_IDS` | Comma-separated Notion user UUIDs |

### Commonly customized keys

| Key | Default | When to change |
|-----|---------|----------------|
| `NOTION_AGENT_GIT_BASE_BRANCH` | `acceptance` | Ticket branches are cut from the latest `origin/<this>`. Keep `acceptance`; `done` ports the work to `dev` |
| `NOTION_AGENT_BRANCH_PREFIX` | `fix` | Branch naming preference |
| `NOTION_AGENT_GIT_REQUIRE_CLEAN_WORKTREE` | `true` | Set `false` only if you accept intake on dirty trees |
| `NOTION_SINGLE_TICKET_MODE` | `true` | Set `false` for parallel ticket intake |
| `NOTION_AGENT_WORKTREE_MODE` | `false` | Set `true` for one git worktree per ticket |
| `NOTION_AGENT_MODEL` | `composer-2.5` | Cheap model for script-driven `cursor-agent` calls (see § Model selection below) |
| `NOTION_SPRINT_ASSIGN_ON_INTAKE` | `true` | Set `false` to disable backlog→sprint auto-assign |
| `NOTION_CURRENT_SPRINT` | _(auto)_ | Override current sprint option text (e.g. `Sprint Week 33+34`) |

### Multi-data-source keys (when needed)

| Key | Value |
|-----|-------|
| `NOTION_DATA_SOURCE_ID` | Data source UUID |
| `NOTION_API_VERSION` | `"2025-09-03"` |

### Optional GitLab flow keys

| Key | Description |
|-----|-------------|
| `GITLAB_TOKEN` | PAT (`glpat-...`) or OAuth token from `glab auth login` |
| `GITLAB_TARGET_BRANCH` | MR target (default `acceptance`) |
| `GITLAB_REVIEWER_IDS` | Reviewer IDs on the acceptance and dev MRs, required by `notion-auto done` and `notion-auto push` (this team: Goran and Stefan) |
| `GITLAB_MR_AUTHOR_ID` | GitLab user id of the MR author; done/push refuse a token owned by anyone else (this team: Djordje) |
| `GITLAB_PROJECT_ID` | Auto-inferred from git remote if omitted |
| `GITLAB_AUTO_MERGE` | `notion-auto done` default: `false`. Leave it off. |
| `NOTION_DEPLOYING_STATUS` | Ticket status after the MRs open (default empty: the ticket stays `In progress`) |
| `GITLAB_MR_WATCH` | `notion-auto mr-watch` fixes review threads, merges when approved, and reports the deploy (default `false`) |
| `GITLAB_MR_WATCH_REVIEW_INTERVAL_SECONDS` / `GITLAB_MR_WATCH_DEPLOY_INTERVAL_SECONDS` | Bridge timers for the two passes (default `900` / `900`, every 15 minutes) |
| `GITLAB_MR_WATCH_DISCOVER` | `true` (default): each review pass also watches your own open MRs into acceptance/dev that `done`/`push` did not register |
| `GITLAB_MR_WATCH_AGENT` | Agent that fixes review threads: `claude` (default) or `cursor` |
| `GITLAB_DEPLOY_JOB_NAME` | CI job that marks the target branch as deployed (default `deploy-<target>`) |
| `NOTION_QA_CONFIRM_TEXT` | "How to confirm" text in the QA comment after the deploy (default: reply "Confirmed on acceptance", or reply with what went wrong) |
| `NOTION_DEPLOYED_STATUS` / `NOTION_DEPLOYED_COMMENT` / `NOTION_DEPLOYED_MENTION_IDS` | Ticket status, comment text, and Notion user ids to tag after the deploy (defaults `Done(Not released)`, `Live on acceptance`, none) |
| `GITLAB_PORT` / `GITLAB_PORT_TARGETS` / `GITLAB_ACCEPTANCE_REVIEWER_IDS` | Port to `dev` from `done`/`push` (defaults `true` / `acceptance,dev` / `GITLAB_REVIEWER_IDS`) |
| `NOTION_CLEANUP_STATUS` | Status that removes the ticket worktree (default `Done(Not released)`) |
| `GITLAB_REVIEW_ON_ASSIGN` | Write `@notion-review-<iid>.md` when you are assigned (default `false`) |
| `GITLAB_REVIEW_AUTO_DISPATCH` | After the handoff, start the review agent in the background (default `false`) |
| `GITLAB_REVIEW_AGENT` | Unattended review agent: `cursor` (cursor-agent, default) or `claude` (Claude Code) |
| `GITLAB_REVIEW_CLAUDE_BIN` | Path to `claude` when it is not on PATH, in `~/.local/bin`, or in the editor extension |
| `GITLAB_REVIEW_AUTO_PUBLISH` | Allow the dispatched agent to post findings with `review-comment` (default `false`) |
| `SLACK_REVIEW_WATCH` | Bridge runs `notion-auto slack-review`: review MRs you are mentioned on in Slack, approve once every thread is resolved (default `false`) |
| `SLACK_TOKEN` | Slack user token (`xoxp-...`) with `groups:history` / `channels:history`, or a bot token whose bot is in the channel |
| `SLACK_REVIEW_CHANNEL_ID` / `SLACK_REVIEW_USER_ID` | Channel to watch and the Slack user whose mentions trigger a review |
| `SLACK_REVIEW_INTERVAL_SECONDS` | Bridge timer for slack-review (default `60`) |
| `SLACK_REVIEW_AUTO_APPROVE` / `SLACK_REVIEW_REQUIRE_PIPELINE` | Approve when every thread is resolved / only after the head pipeline passed (both default `true`) |

See `.notion.local.example` for all options with inline comments.

### Model selection (token cost)

Use two tiers:

| Context | Model | How it is set |
|---------|-------|----------------|
| **IDE Agent chat** (implementation, debugging) | Your chosen model in Cursor UI | You pick in chat — scripts do not override |
| **Script-driven `cursor-agent`** (intake dispatch, MCP handoff) | Cheap model (default `composer-2.5`) | `NOTION_AGENT_MODEL` in `.notion.local` |

Most toolkit commands (`notion-auto done`, `reply-latest`, polling, intake fetch) call Notion/GitLab APIs directly and **do not use LLM tokens**.

Add to `.notion.local`:

```bash
NOTION_AGENT_MODEL="composer-2.5"
# alternatives: "auto"  |  "inherit" (skip injection, use cursor-agent default)
# optional override for scripts/notion-mcp-handoff.sh only:
# NOTION_MCP_HANDOFF_MODEL="auto"
```

To start a background Claude Code session per ticket instead of cursor-agent, set `NOTION_AGENT_COMMAND='notion-auto launch'` (see README, "Ticket agents"). `NOTION_AGENT_MODEL` does not apply to it; use `NOTION_AGENT_LAUNCH_MODEL`.

Intake injects `--model` into `NOTION_AGENT_COMMAND` unless the command already includes `--model` or `NOTION_AGENT_MODEL=inherit`.

For in-chat auxiliary work (Notion MCP reads, GitLab status checks), copy `scripts/notion-ticket-agent-rules.md` to `.notion/agent-rules.md`. Those rules ask the agent to delegate repetitive Notion/GitLab fetches to a cheap subagent while keeping your premium model for code changes. That guidance is not enforced by scripts.

---

## 5) Seed agent rules

```bash
mkdir -p /path/to/your/repo/.notion
cp /path/to/notion-automation-toolkit/scripts/notion-ticket-agent-rules.md /path/to/your/repo/.notion/agent-rules.md
```

Default path is already set in example config:

```bash
NOTION_AGENT_RULES_FILE=".notion/agent-rules.md"
```

If this file is missing, intake falls back to built-in default rules (less team-specific).

### Sprint / backlog automation

Development Board backlog views show tickets where **Sprint is empty**. When intake runs (status moves to `NOTION_TRIGGER_STATUS`), the toolkit:

1. Resolves the current sprint (`NOTION_CURRENT_SPRINT`, or auto-detect by ISO week against Sprint options like `Sprint Week 33+34`)
2. Sets **Sprint** on the triggered page when that property is empty
3. Cascades the same Sprint to related **Sub-item** pages that are still empty (sub-tasks stay in backlog if only the parent is assigned)

Disable with `NOTION_SPRINT_ASSIGN_ON_INTAKE=false`. Property names default to `Sprint` / `Sub-item`.

---

## 6) Validate and start

```bash
notion-auto check --workspace /path/to/your/repo
notion-auto start --workspace /path/to/your/repo
```

`check` validates:

**Local config (always):**

- `NOTION_API_TOKEN` is set
- `NOTION_DATABASE_ID` is set
- `NOTION_ON_MATCH_COMMAND` is set
- Local git ignores cover `.notion/`, `.notion.local`, `notion-handoff.md`

**Extended check (when `--check`, unless `--skip-live-check`):**

- Notion API token authenticates (`/users/me`)
- Database or data source is accessible with the integration
- `NOTION_STATUS_PROPERTY` exists with type `status` or `select`
- `NOTION_TRIGGER_STATUS` matches an option in the database schema (exact text)
- `NOTION_ASSIGNEE_PROPERTY` exists with type `people`
- `NOTION_ASSIGNEE_IDS` recognized by workspace (when set)
- Agent rules file exists at `NOTION_AGENT_RULES_FILE` (warns if missing)
- Git base branch exists (warns if missing)
- `cursor-agent` on PATH (warns if missing)
- `GITLAB_TOKEN` configured (warns if missing)

Skip live API calls when offline or token not yet shared:

```bash
notion-auto check --workspace /path/to/your/repo --skip-live-check
```

Extended `[FAIL]` items block `check` from completing. `[WARN]` items are advisory.

Keep `start` running in a terminal (or run bridge in tmux/systemd).

Stop:

```bash
notion-auto stop --workspace /path/to/your/repo
```

---

## 7) Trigger flow and verification

When a page in `NOTION_DATABASE_ID`:

1. Has status = `NOTION_TRIGGER_STATUS` (exact match)
2. Assignee is in `NOTION_ASSIGNEE_IDS`
3. (Optional) Matches routing key if configured

Then:

1. Bridge picks the ticket
2. Intake runs
3. Writes:
   - `.notion/handoffs/<branch-flat>.agent-handoff.md`
   - `notion-handoff.md` (stable alias)
4. In Cursor chat attach: `@notion-handoff.md` (or `@notion-handoff-<slug>.md`)
5. After the agent reads it and builds context, it runs `notion-auto consume <file>`, which moves the root alias to the system trash. Remaining root `notion-handoff-*.md` / `notion-review-*.md` files = unconsumed work.

### Manual intake test (recommended during setup)

Skip polling — test intake directly:

```bash
notion-auto intake --workspace /path/to/your/repo --page-id <notion-page-id> --dispatch
```

Success: `notion-handoff.md` appears with ticket title, body, and comments.

---

## 8) Closeout (GitLab MR + Notion status)

When implementation is done:

```bash
notion-auto done --mr-title "<title>" --mr-description-file .notion/mr-description.md
```

The title and description come from the `meetric-mr-create` skill; the toolkit refuses to open a new MR without them. Run it from inside the ticket branch, which is cut from the latest `acceptance`. Every ticket ships to both `acceptance` and `dev`. This:

1. Verifies a clean working tree
2. Checks the branch was cut from `acceptance` (refuses branches cut from `dev` or `main`)
3. Checks the token belongs to `GITLAB_MR_AUTHOR_ID`
4. Pushes the branch and opens or reuses the MR into `acceptance`
5. Cherry-picks the ticket commits onto `<branch>-dev` (cut from the latest `dev`), pushes it, and opens or reuses the MR into `dev`
6. Sets the MR creator as Assignee and assigns `GITLAB_REVIEWER_IDS` as reviewers on both MRs
7. Leaves the Notion ticket `In progress`
8. Registers the acceptance MR (and the dev port MR only with `GITLAB_MR_WATCH_PORT_MRS=true`) with `notion-auto mr-watch` (with `GITLAB_MR_WATCH=true`), with the QA test steps from `--qa-file .notion/qa-instructions.md` (required for a new MR while mr-watch is on)

No MR is opened into `main`. `GITLAB_REVIEWER_IDS` is required. For this team those IDs are Goran and Stefan. If the dev cherry-pick conflicts, resolve it in the printed port worktree, `git cherry-pick --continue`, and re-run `done`.

From then on `mr-watch` (run by the bridge) does the following:

- Every 15 minutes it fixes unresolved review threads on the acceptance MR and ports each fix to the dev MR. The same pass picks up your own MRs opened by hand into acceptance or dev.
- It merges each MR once it is approved and the pipeline passed.
- Every 15 minutes after the acceptance merge it checks the acceptance deploy. Once `GITLAB_DEPLOY_JOB_NAME` (`nonprod-acceptance-deploy`) succeeded, it comments on the ticket tagging `NOTION_DEPLOYED_MENTION_IDS` (QA) with "Live on acceptance", the QA test steps, and how to confirm, then sets `Done(Not released)`, which removes the ticket worktree.

`Released` is set by hand after the production release. See `README.md` § MR Watch.

Requires `GITLAB_TOKEN` and `NOTION_API_TOKEN` in `.notion.local`. See `README.md` § Task Done Flow.

For reviewer-controlled merging of a single branch, use the separate push flow:

```bash
notion-auto push --message "Implement ticket changes"
```

It commits all current changes, pushes the branch, creates or reuses an MR to `acceptance`, ports to `dev` like `done`, sets the MR creator as Assignee, assigns reviewers, and registers the MRs with `mr-watch`. It needs the same `--mr-title` / `--mr-description-file` flags. Configure:

```bash
GITLAB_REVIEWER_IDS="12345,67890"
# Optional fallback when --message is omitted:
# NOTION_PUSH_COMMIT_MESSAGE="Implement ticket changes"
```

If status property is not `Status`:

```bash
notion-auto done --status-property "<your-status-property-name>"
```

When bridge is running and `GITLAB_STATUS_SYNC_ON_MERGE=true`, merged MRs can auto-update Notion status to `Done(Not released)` (configurable). Keep it off while `GITLAB_MR_WATCH` is on. This is **off by default**, one-shot per ticket, and will not regress statuses past the merge target (e.g. Released).

---

## 9) Webhook vs polling

- **Default (recommended):** polling bridge — no Notion webhook, no tunnel.
- Bridge polls every `NOTION_POLL_INTERVAL_SECONDS` (default 15s).
- Notion webhooks are optional and not required.

---

## 10) Multi-ticket worktree mode

Enable in `.notion.local`:

```bash
NOTION_AGENT_WORKTREE_MODE="true"
```

Each ticket gets an isolated git worktree. Switch between tickets:

```bash
notion-auto tickets --checkout
```

For JetBrains IDEs (WebStorm, IntelliJ):

```bash
NOTION_AGENT_IDE="webstorm"
```

Worktrees are created outside the repo at `../{repo-name}-worktrees/`. Cursor users can keep the default nested layout.

See `README.md` § Multi-Ticket Worktree Switching for full options.

---

## Troubleshooting

### `notion-auto: command not found`

- Run `npm link` from toolkit directory
- Ensure `~/.local/bin` is on `PATH`

### `Bridge did not report ready state in time`

The launcher waits for the polling bridge to finish its first-run status snapshot. Large ticket databases paginate slowly and used to exceed a 15s wait.

- Restart `notion-auto start --workspace <path>` after updating the toolkit (ready wait is now 180s).
- Do not change ticket status until the launcher prints `Automation is ready`.
- If you already flipped status during a failed start, change it away from the trigger status and back again after the bridge is ready.

### Check passes but bridge never picks tickets

1. **Status text** — `NOTION_TRIGGER_STATUS` must match Notion option exactly (including spaces and capitalization).

**Ticket still in backlog after intake**

1. Confirm the page has a `Sprint` property (or set `NOTION_SPRINT_PROPERTY`).
2. Set `NOTION_CURRENT_SPRINT` to the exact option text if ISO-week auto-detect is wrong.
3. For sub-tasks: confirm the parent’s `Sub-item` relation lists them; cascade only updates empty Sprint values.
2. **Assignee filter** — ticket assignee UUID must be in `NOTION_ASSIGNEE_IDS`.
3. **Property names** — `NOTION_STATUS_PROPERTY` and `NOTION_ASSIGNEE_PROPERTY` must match database column names exactly.
4. **Bridge running?** — `notion-auto start` must stay alive; check `.notion/runtime.json` and `.notion/bridge.log` (every bridge and intake line, timestamped; `NOTION_BRIDGE_LOG_FILE` moves it, `off` disables it).
5. **Dedupe** — same ticket won't retrigger within `NOTION_DEDUPE_SECONDS` (default 120s). Change status away and back, or wait.
6. **Single-ticket mode** — with `NOTION_SINGLE_TICKET_MODE=true`, only one ticket processes at a time. A ticket that arrives while another intake runs is logged as `Waiting to dispatch` and picked up on a later poll, also after a bridge restart.
7. **Intake failed** — the log shows `Command failed` and the manual `notion-auto intake ... --page-id <id>` command to re-run.

### Notion API errors

| Error | Cause | Fix |
|-------|-------|-----|
| `401 Unauthorized` | Invalid or revoked token | Re-copy token from Notion integration settings |
| `404 Not Found` | Database not shared with integration | Share database with integration |
| `multiple data sources are not supported` | Multi-source database | Add `NOTION_DATA_SOURCE_ID` + `NOTION_API_VERSION="2025-09-03"` |
| Empty page body | Integration lacks content access | Ensure integration has read access; check page is in shared database |

### Git / branch errors during intake

| Error | Fix |
|-------|-----|
| `Refusing branch checkout because working tree has tracked changes` | Commit/stash changes, or set `NOTION_AGENT_GIT_REQUIRE_CLEAN_WORKTREE=false` |
| Wrong base branch | Set `NOTION_AGENT_GIT_BASE_BRANCH` to your repo's actual base |
| Branch already exists | Expected on retrigger — handoff is rewritten, branch is reused |

### GitLab done-flow errors

| Error | Fix |
|-------|-----|
| `GITLAB_TOKEN is required` | Add `GITLAB_TOKEN` to `.notion.local` or use `--push-only true` |
| Auto-merge | Off by default. Both MRs stay open for a person to merge. Do not set `GITLAB_AUTO_MERGE=true`. |
| OAuth token expired | Re-run `glab auth login`, copy new token from `~/.config/glab-cli/config.yml` |

### Manual fallback (no polling)

If polling setup is blocked, generate a handoff from a ticket URL:

```bash
/path/to/notion-automation-toolkit/scripts/notion-mcp-handoff.sh \
  --workspace /path/to/your/repo \
  --ticket "https://www.notion.so/..."
```

Requires Cursor Notion MCP authenticated and `cursor-agent` installed.

---

## Setup checklist

- [ ] Node 18+ and git available
- [ ] `notion-auto` installed via `npm link`
- [ ] Target workspace initialized (`notion-auto init`)
- [ ] Notion integration created; database shared with integration
- [ ] `.notion.local` filled with token, database ID, status/assignee config
- [ ] `NOTION_AGENT_MODEL="composer-2.5"` set (or `inherit` if using cursor-agent default)
- [ ] `.notion/agent-rules.md` copied
- [ ] `notion-auto check` passes
- [ ] Test intake works (`notion-auto intake --page-id ...` or live status change)
- [ ] `@notion-handoff.md` attachable in Cursor
- [ ] (Optional) GitLab token configured for `notion-auto done`
