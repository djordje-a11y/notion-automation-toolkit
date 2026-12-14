# AI Agent Setup Runbook

Use this document when setting up Notion automation for a user. The goal is:

**user fills `.notion.local` → agent runs the rest → user verifies one test ticket.**

Detailed reference: `SETUP_GUIDE.md`. Command reference: `README.md`.

---

## What the user must provide

These values cannot be inferred reliably. Ask the user (or read from an existing config they paste):

| Value | Why user input is required |
|-------|---------------------------|
| `NOTION_API_TOKEN` | Secret; usually from Notion admin or user's integration |
| `NOTION_DATABASE_ID` | Workspace-specific ticket database |
| `NOTION_DATA_SOURCE_ID` | Only when database has multiple data sources |
| `NOTION_TRIGGER_STATUS` | Must match **exact** status option text in Notion (team board: `In progress`) |
| `NOTION_STATUS_PROPERTY` | Property name in their database (often `Status`) |
| `NOTION_ASSIGNEE_PROPERTY` | Property name in their database (often `Assignee` or `Assigned To`) |
| `NOTION_ASSIGNEE_IDS` | Notion user UUID(s) allowed to trigger automation |
| `NOTION_AGENT_GIT_BASE_BRANCH` | Branch ticket branches are cut from (`acceptance`; `done` also ports the work to `dev`) |

Optional (only if using GitLab done/push flows):

| Value | Why |
|-------|-----|
| `GITLAB_TOKEN` | GitLab PAT or OAuth token for MR creation |
| `GITLAB_TARGET_BRANCH` | MR target branch (default `acceptance`) |
| `GITLAB_REVIEWER_IDS` | Required by `notion-auto done` and `notion-auto push` to assign Goran and Stefan as reviewers |
| `GITLAB_MR_AUTHOR_ID` | GitLab user id of the MR author (Djordje); done/push refuse a token owned by anyone else |
| `GITLAB_MR_WATCH` | `true` to let `notion-auto mr-watch` fix review threads, merge when approved, and report the deploy |
| `NOTION_DEPLOYED_MENTION_IDS` | Notion user id(s) tagged in the "Live on acceptance" comment (Ognjen) |

Optional sprint/backlog hygiene (enabled by default on intake):

| Value | Why |
|-------|-----|
| `NOTION_CURRENT_SPRINT` | Override when auto ISO-week detect picks the wrong Sprint option |
| `NOTION_SPRINT_ASSIGN_ON_INTAKE` | Set `false` to disable assign + Sub-item cascade |

Notion-side actions the user (or admin) must confirm:

1. Internal integration exists and token is copied.
2. Ticket database is **shared with the integration** (Share → add integration).
3. Trigger status option exists in the Status property.
4. Assignee property is type **People**.

How to find IDs: see **"Finding Notion IDs"** in `SETUP_GUIDE.md`.

---

## What the agent automates

After `.notion.local` exists, run these without asking unless a step fails:

```bash
# 1) Install CLI (once per machine)
cd /path/to/notion-automation-toolkit
npm config set prefix "$HOME/.local" --location=user
npm link

# 2) Bootstrap target workspace
notion-auto init --workspace /path/to/target-repo

# 3) Create config (if not already present)
cp /path/to/notion-automation-toolkit/.notion.local.example /path/to/target-repo/.notion.local
# Then fill values from user input — see SETUP_GUIDE.md "Configuration reference"

# 4) Seed agent rules
mkdir -p /path/to/target-repo/.notion
cp /path/to/notion-automation-toolkit/scripts/notion-ticket-agent-rules.md /path/to/target-repo/.notion/agent-rules.md

# 5) Validate
notion-auto check --workspace /path/to/target-repo

# 6) Start bridge (keep running)
notion-auto start --workspace /path/to/target-repo
```

Do **not** commit `.notion.local`, `.notion/`, `notion-handoff.md`, or `notion-review.md` to git. `notion-auto init` adds local-only ignores for those paths. Named aliases (`notion-handoff-<slug>.md`, `notion-review-<iid>.md`) stay unignored so Cursor can `@`-attach them.

---

## Setup workflow (step by step)

### Phase 0 — Confirm prerequisites

Verify or install:

- **Node.js 18+** (`node --version`)
- **git** repo at target workspace
- **npm** (no `npm install` needed in toolkit — zero runtime dependencies)
- **notion-auto** on PATH after `npm link`

Optional later:

- `cursor-agent` — only if using auto-dispatch or MCP handoff script
- `fzf` — nicer worktree picker (`notion-auto tickets --checkout`)
- `glab` / GitLab token — only for `notion-auto done`
- `meetric-mr-create` and `meetric-code-review` skills in `~/.cursor/skills` (Cursor) and/or `~/.claude/skills` (Claude Code) — required whenever agents open MRs or review them. Install from the `meetric-ai-skills` repo with `./scripts/install.sh`.

### Phase 1 — Collect config from user

Use this prompt template:

```text
Please provide or confirm these values for .notion.local:

1. Notion API token (ntn_... or secret_...)
2. Ticket database URL or database ID
3. Status property name (e.g. "Status")
4. Exact trigger status option text (e.g. "In progress")
5. Assignee property name (e.g. "Assigned To")
6. Your Notion user ID(s) for NOTION_ASSIGNEE_IDS
7. Git base branch for new ticket branches ("acceptance"; work is ported to dev as well)

Also confirm:
- The integration is shared with the ticket database
- You have permission to change ticket status for testing
```

If the database has multiple data sources, also collect `NOTION_DATA_SOURCE_ID` and set `NOTION_API_VERSION="2025-09-03"`.

### Phase 2 — Write `.notion.local`

Copy from `.notion.local.example` into the **target repo root** (not the toolkit repo):

```bash
cp /path/to/notion-automation-toolkit/.notion.local.example /path/to/target-repo/.notion.local
```

Fill required keys. Minimum working set:

```bash
NOTION_API_TOKEN="..."
NOTION_DATABASE_ID="..."
NOTION_TRIGGER_STATUS="..."          # exact match, case-sensitive
NOTION_STATUS_PROPERTY="Status"
NOTION_ASSIGNEE_PROPERTY="Assigned To"
NOTION_ASSIGNEE_IDS="uuid-here"
NOTION_AGENT_GIT_BASE_BRANCH="acceptance"    # cut from latest acceptance; done opens the acceptance MR + a <branch>-dev port MR
NOTION_AGENT_CREATE_CHAT="false"
NOTION_AGENT_MODEL="composer-2.5"             # script-driven agent only; IDE chat = user's model
```

See full key reference in `SETUP_GUIDE.md` (including § Model selection).

### Phase 3 — Bootstrap workspace

```bash
notion-auto init --workspace /path/to/target-repo
mkdir -p /path/to/target-repo/.notion
cp /path/to/notion-automation-toolkit/scripts/notion-ticket-agent-rules.md /path/to/target-repo/.notion/agent-rules.md
```

### Phase 4 — Validate

```bash
notion-auto check --workspace /path/to/target-repo
```

Expected: all `[OK]` for local config, then extended check with no `[FAIL]`:

- `NOTION_API_AUTH`, `NOTION_DATABASE_ACCESS` (or `NOTION_DATA_SOURCE_ACCESS`)
- `NOTION_STATUS_PROPERTY`, `NOTION_TRIGGER_STATUS`, `NOTION_ASSIGNEE_PROPERTY`

Warnings (`[WARN]`) for missing agent rules, cursor-agent, or GitLab token are OK if not using those features.

Skip live Notion API validation when needed:

```bash
notion-auto check --workspace /path/to/target-repo --skip-live-check
```

### Phase 5 — Start and test

```bash
notion-auto start --workspace /path/to/target-repo
```

Ask user to:

1. Wait until the launcher prints `Automation is ready` (large ticket databases can take a minute to snapshot).
2. Open a ticket assigned to them in the configured database.
3. Change status to `NOTION_TRIGGER_STATUS` (exact text).
4. Wait ~15 seconds (default poll interval).

Success criteria:

- Bridge logs show ticket matched and intake ran.
- Files appear:
  - `notion-handoff.md` in repo root
  - `.notion/handoffs/<branch>.agent-handoff.md`
- User can attach `@notion-handoff.md` in Cursor chat.
- After the agent reads the handoff and builds context, it must move the root alias (`notion-handoff-<slug>.md` / `notion-handoff.md`) out of the root with `notion-auto consume <file>` (to the system trash, or `.notion/consumed/` when there is none). Remaining root handoff files = unconsumed tickets.

Manual intake test (bypasses polling — useful for debugging):

```bash
notion-auto intake --workspace /path/to/target-repo --page-id <notion-page-id> --dispatch
```

For several tickets at once, run `notion-auto handoff` and paste the ticket links (any text containing them; empty line to finish), or pass them as arguments. Each goes through `intake --dispatch` in turn, and a summary lists the `@notion-handoff-<slug>.md` to attach for each. The repo is remembered after the first run (`~/.config/notion-auto/workspace`), so it works from any folder; `--no-dispatch` makes handoffs without branches or worktrees.

Without `NOTION_API_TOKEN` (leave it unset), intake reads the ticket through Claude Code and the Notion MCP: one small-model run (`NOTION_MCP_MODEL`, default `haiku`, about one cent) fetches the page, its data source, its comments and the images it cites, and the script converts the raw results, so the handoff matches the token version. The Sprint assignment is written through the MCP too. `--page-id` also takes the ticket URL. The bridge can not poll without a token, so start intake by hand for each ticket; `claude mcp list` must show `notion` connected. Log: `.notion/intake/notion-mcp.log`.

### Phase 6 — Optional GitLab done-flow

If user wants push + MR, add to `.notion.local`:

```bash
GITLAB_TOKEN="glpat-..."          # the MR author's token (GitLab makes the token owner the author)
GITLAB_TARGET_BRANCH="acceptance"
GITLAB_MR_AUTHOR_ID="12345"
NOTION_CLEANUP_STATUS="Done(Not released)"
```

Every ticket ships to both `acceptance` and `dev`. The ticket branch is cut from the latest `acceptance`; `done` ports its commits to `dev` (`GITLAB_PORT_TARGETS`, default `acceptance,dev`).

Then after implementation, from the acceptance-based ticket worktree:

```bash
notion-auto done --mr-title "<title>" --mr-description-file .notion/mr-description.md --qa-file .notion/qa-instructions.md
```

It checks the branch was cut from `acceptance` and the token belongs to `GITLAB_MR_AUTHOR_ID`. Then it pushes the branch and opens the MR into `acceptance`. It cherry-picks the commits onto `<branch>-dev` (cut from the latest `dev`) and opens the MR into `dev`. On both MRs it sets the MR creator as Assignee and assigns `GITLAB_REVIEWER_IDS` as reviewers. It leaves the ticket `In progress`, and (with `GITLAB_MR_WATCH=true`) hands the acceptance MR to `notion-auto mr-watch`. The dev port MR still gets the review fixes but is merged by hand; set `GITLAB_MR_WATCH_PORT_MRS=true` to have mr-watch follow it too. On a cherry-pick conflict it stops with the port worktree path: resolve there, `git cherry-pick --continue`, and re-run `done`.

Configure the reviewers (numeric GitLab user IDs for Goran and Stefan):

```bash
GITLAB_REVIEWER_IDS="12345,67890"
```

Agents must write the MR title and description by following the `meetric-mr-create` skill, plus QA test steps for Ognjen in `.notion/qa-instructions.md` (rules in `scripts/notion-ticket-agent-rules.md`). They show all three to the user, then pass them with `--mr-title "<title>" --mr-description-file .notion/mr-description.md --qa-file .notion/qa-instructions.md`. The toolkit no longer generates MR text: without the title and description (and, with `GITLAB_MR_WATCH=true`, the QA file), `done` and `push` refuse to open a new MR.

`notion-auto push --message "Implement ticket changes"` is the shortcut that also commits: it commits all current changes, pushes, creates or reuses the MR, ports to `dev` like `done`, sets the creator as Assignee, assigns the reviewers, needs the same `--mr-title` / `--mr-description-file` flags, and registers the MRs with `mr-watch`.

### Phase 7 — MR watch (fix, merge, report the deploy)

```bash
GITLAB_MR_WATCH="true"
GITLAB_MR_WATCH_AGENT="claude"
GITLAB_DEPLOY_JOB_NAME="nonprod-acceptance-deploy"
NOTION_DEPLOYED_STATUS="Done(Not released)"
NOTION_DEPLOYED_COMMENT="Live on acceptance"
NOTION_DEPLOYED_MENTION_IDS="<Ognjen's Notion user id>"
```

The bridge then runs `notion-auto mr-watch` on two timers:

- Every 15 minutes (`GITLAB_MR_WATCH_REVIEW_INTERVAL_SECONDS`): it first starts watching any of your own open, non-draft MRs into `acceptance` or `dev` that nothing registered yet (opened by hand or with meetric-mr-create; `GITLAB_MR_WATCH_DISCOVER=false` turns that off). Then unresolved review threads on the acceptance MR go to the agent in the ticket worktree. The watcher pushes its commits, cherry-picks them onto the `-dev` port MR, replies on each thread, and resolves the fixed ones; threads the agent declines (and threads on the dev MR) stay open for a person. When an MR has no open thread, a reviewer approved after the last automatic fix, and the pipeline passed, it merges that MR. The acceptance and dev MRs merge independently.
- Every 15 minutes (`GITLAB_MR_WATCH_DEPLOY_INTERVAL_SECONDS`) after the acceptance merge: once `GITLAB_DEPLOY_JOB_NAME` succeeded in an `acceptance` pipeline that contains the merge commit, it comments on the ticket mentioning `NOTION_DEPLOYED_MENTION_IDS` (QA): "Live on acceptance", the QA test steps, and how to confirm (reply "Confirmed on acceptance" or describe what failed). The comment is posted as you through Claude Code and the Notion MCP (`NOTION_COMMENT_VIA=mcp`, default; the token is the fallback), so `claude mcp list` must show `notion` connected. It then sets the status to `Done(Not released)` and cleans up after the ticket (intake files, root handoff alias, and the worktree when it is clean and pushed; by hand: `notion-auto cleanup --page-id <id>`). Without `NOTION_API_TOKEN` the status read and write and the duplicate-comment check also go through Claude Code and the Notion MCP; the bridge can not poll without a token, so run `mr-watch` from cron. The dev merge never changes the ticket. `Released` is set by hand after the production release.

Without the bridge, run it from cron: `*/15 * * * * notion-auto mr-watch --workspace /path/to/target-repo`. Inspect with `notion-auto mr-watch --list`; register an MR by hand with `notion-auto mr-watch --add --mr-iid <id>`. Agent logs go to `.notion/mr-watch/<iid>.agent.log`.

To get a review handoff when someone assigns you on GitLab (same `@file` flow as tickets):

```bash
GITLAB_REVIEW_ON_ASSIGN="true"
```

Open a new Cursor chat and attach `@notion-review-<iid>.md`. The agent reviews by following the `meetric-code-review` skill and asks before every GitLab write. After the agent consumes the handoff (read + context built), it must run `notion-auto consume notion-review-<iid>.md` (which also takes `notion-review.md` if it is the same MR). Remaining root `notion-review-*.md` files = unconsumed reviews. Post only when the user asks:

```bash
notion-auto review-comment --mr-iid <id> --body "<comment>"
```

To have `cursor-agent` review and post comments when you are assigned (it follows the `meetric-code-review` method and comment style; `GITLAB_REVIEW_AUTO_PUBLISH` stands in for the skill's confirm-before-posting step, and it never approves):

```bash
GITLAB_REVIEW_ON_ASSIGN="true"
GITLAB_REVIEW_AUTO_DISPATCH="true"
GITLAB_REVIEW_AUTO_PUBLISH="true"
```

Or run one MR immediately:

```bash
notion-auto review-run --mr-iid <id>
```

### Phase 8 — Optional Slack review watch (review when mentioned, approve when resolved)

The user creates a Slack app with User Token Scopes `groups:history` and `channels:history`, installs it, and gives you the `xoxp-...` token. Steps are in `README.md` § Slack Review Watch. Add:

```bash
SLACK_REVIEW_WATCH="true"
SLACK_TOKEN="xoxp-..."                    # Slack user token with groups:history
SLACK_REVIEW_CHANNEL_ID="C0C6JLEGFFS"     # #project-reviews
SLACK_REVIEW_USER_ID="U0ARRFCKGRL"        # whose mentions trigger a review
GITLAB_REVIEW_AGENT="claude"
```

Then run `notion-auto slack-review --check` (expect three `[OK]`) and restart the bridge. Each minute it reviews MRs where the user is mentioned in the channel and is a GitLab reviewer (never their own MRs). A later mention runs a re-review that replies on and resolves the user's own fixed threads. It approves the MR once every thread is resolved, the last complete review covered the head, and the pipeline passed. Test with `notion-auto slack-review --mr-url <mr url>`.

---

## Mode selection

| Mode | When to use | User config burden |
|------|-------------|-------------------|
| **Full polling** (default) | Daily ticket flow | `.notion.local` + keep bridge running |
| **Manual MCP handoff** | Ad-hoc / no always-on bridge | Notion MCP in Cursor + ticket URL only |

Manual fallback:

```bash
/path/to/notion-automation-toolkit/scripts/notion-mcp-handoff.sh \
  --workspace /path/to/target-repo \
  --ticket "https://www.notion.so/..."
```

---

## Troubleshooting (agent quick reference)

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `notion-auto: command not found` | PATH | Add `~/.local/bin` to PATH; re-run `npm link` |
| `Bridge did not report ready state in time` | Baseline query of a large ticket DB exceeded the old 15s launcher wait | Restart with the updated toolkit (ready wait is 180s). Wait for `Automation is ready` before changing ticket status. |
| Bridge never picks ticket | Status text mismatch | `NOTION_TRIGGER_STATUS` must match Notion option **exactly** |
| Bridge never picks ticket | Assignee filter | Confirm page assignee is in `NOTION_ASSIGNEE_IDS` |
| Bridge never picks ticket | Wrong property names | Fix `NOTION_STATUS_PROPERTY` / `NOTION_ASSIGNEE_PROPERTY` |
| `401` / `403` from Notion | Token or sharing | Re-copy token; share database with integration |
| `multiple data sources are not supported` | Multi-source DB | Set `NOTION_DATA_SOURCE_ID` + `NOTION_API_VERSION="2025-09-03"` |
| Check passes, intake fails | Git state | Ensure clean worktree if `NOTION_AGENT_GIT_REQUIRE_CLEAN_WORKTREE=true` |
| Handoff empty / no attachments | Page permissions | Integration needs read access to page content and files |
| Ticket stays in backlog after intake | Sprint not set / wrong option | Confirm `Sprint` property exists; set `NOTION_CURRENT_SPRINT` to exact option text; ensure integration can update pages |
| Sub-tasks still in backlog | Cascade missed | Confirm `Sub-item` relation is populated; `NOTION_SPRINT_CASCADE_SUBITEMS=true` |
| `GITLAB_TOKEN is required` | Done-flow not configured | Add token or use `--push-only true` |
| slack-review `channel_not_found` / `not_in_channel` | Token cannot read the channel | User token: add `groups:history` and reinstall the app; bot token: invite the bot to the channel |
| slack-review mention ignored | Not a reviewer, or own MR | Expected: only MRs listing the user as reviewer are reviewed |
| slack-review never approves | Open thread, failed pipeline, or incomplete review | `notion-auto slack-review --list` shows the last error; mention again or run `--mr-url` to retry |

Full troubleshooting: `SETUP_GUIDE.md` § Troubleshooting.

---

## Verification checklist

Before telling the user setup is complete, confirm:

- [ ] `notion-auto check` exits 0 (no extended `[FAIL]` items)
- [ ] `.notion.local` is in target repo root and git-ignored
- [ ] `NOTION_AGENT_MODEL` set (default `composer-2.5` for script-driven agent; IDE chat unchanged)
- [ ] `.notion/agent-rules.md` exists
- [ ] Bridge process is running (`notion-auto start`)
- [ ] Test ticket triggered intake OR manual `notion-auto intake --page-id ...` succeeded
- [ ] `notion-handoff.md` exists and contains ticket title/body
- [ ] User knows to attach `@notion-handoff.md` in Cursor

---

## Security reminders for agents

- Never commit, paste into PRs, or log full `NOTION_API_TOKEN` / `GITLAB_TOKEN`.
- Keep secrets in target repo `.notion.local` only (local, ignored).
- Do not copy production tokens into the toolkit repo itself.
