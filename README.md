# Notion Automation Toolkit (Standalone)

Reusable Notion -> local agent automation for any git workspace.

This toolkit is intentionally **outside product repos** and writes local runtime files under each workspace's `.notion/` folder.

For full first-time setup, see `SETUP_GUIDE.md`.

For AI agent setup (user fills `.notion.local`, agent runs the rest), see `AGENTS.md`.

Planned next-step automation ideas are tracked in `TODO.md`.

## Ticket statuses

The team board uses these Status options: Triage, Scope, Backlog, Ready for dev, Duplicate, Cancelled, In progress, On hold / Blocked, Done(Not released), Released. The toolkit uses three of them:

| Status | Who sets it | What the toolkit does |
|--------|-------------|-----------------------|
| `In progress` (`NOTION_TRIGGER_STATUS`) | You, from any other status | Intake: worktree cut from the latest `acceptance`, sprint assigned, handoff written |
| `Done(Not released)` (`NOTION_DEPLOYED_STATUS`, `NOTION_CLEANUP_STATUS`) | `mr-watch`, after the acceptance deploy | Comment tagging QA with test steps and how to confirm; the ticket worktree is removed |
| `Released` | You, after the production release | Nothing |

`notion-auto done` leaves the ticket `In progress` while the MRs are in review.

## Setup in brief

1. User (or admin) provides Notion integration token, database ID, and property names → written to **`.notion.local`** in the target repo.
2. Agent or developer runs `notion-auto init`, copies agent rules, `notion-auto check`, `notion-auto start`.
3. User changes a ticket status to the trigger value → `@notion-handoff.md` is ready in Cursor.

There is no separate `.env` file. All workspace config lives in `.notion.local` (git-ignored).

## What You Get

- One CLI for all operations: `notion-auto`
- Workspace-scoped execution (`--workspace /path/to/repo`)
- Stable easy-attach handoff alias for Cursor `@`:
  - `notion-handoff.md`
- Branch-specific handoff file:
  - `.notion/handoffs/<branch-flat>.agent-handoff.md`
- Safe retrigger behavior:
  - existing ticket branch is reused (not reset from base)
  - handoff is rewritten with latest Notion comment only
- Poll-based trigger flow (no tunnel/webhook setup needed)
- Sprint/backlog hygiene on intake: assign current Sprint + cascade to Sub-items
- Local-only files ignored through `.git/info/exclude` (no product repo pollution)

## Quick Start

1. Install CLI once (recommended):

```bash
cd /path/to/notion-automation-toolkit
npm config set prefix "$HOME/.local" --location=user
npm link
```

If `notion-auto` is not found, ensure `~/.local/bin` is on `PATH`:

```bash
grep -q 'HOME/.local/bin' ~/.bashrc || echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
```

2. Initialize a target workspace:

```bash
notion-auto init --workspace /path/to/repo
```

This ensures local ignore entries for `.notion/`, `.notion.local`, and `notion-handoff.md`.

3. Create workspace config (`.notion.local` — not `.env`):

```bash
cp /path/to/notion-automation-toolkit/.notion.local.example /path/to/repo/.notion.local
```

Fill required values — see `SETUP_GUIDE.md` (Finding Notion IDs + §4 Required keys). Minimum: `NOTION_API_TOKEN`, `NOTION_DATABASE_ID`, `NOTION_TRIGGER_STATUS`, `NOTION_ASSIGNEE_PROPERTY`, `NOTION_ASSIGNEE_IDS`.

Keep auto chat creation disabled (recommended default):

```bash
# in /path/to/repo/.notion.local
NOTION_AGENT_CREATE_CHAT="false"
NOTION_AGENT_MODEL="composer-2.5"   # script-driven agent only; IDE chat keeps your chosen model
```

4. Seed workspace-local agent rules (ignored from git):

```bash
mkdir -p /path/to/repo/.notion
cp /path/to/notion-automation-toolkit/scripts/notion-ticket-agent-rules.md /path/to/repo/.notion/agent-rules.md
```

5. Validate config (local + live Notion API when online):

```bash
notion-auto check --workspace /path/to/repo
```

`check` verifies config, authenticates the Notion token, confirms database access, and validates status/assignee property names. Use `--skip-live-check` to validate config files only.

6. Start automation:

```bash
notion-auto start --workspace /path/to/repo
```

7. Stop automation:

```bash
notion-auto stop --workspace /path/to/repo
```

## Commands

```bash
notion-auto init         --workspace /path/to/repo
notion-auto check        --workspace /path/to/repo
notion-auto start        --workspace /path/to/repo
notion-auto stop         --workspace /path/to/repo
notion-auto bridge       --workspace /path/to/repo
notion-auto handoff                                    # paste ticket links (empty line to finish): branch, worktree and handoff for each
notion-auto intake       --workspace /path/to/repo --page-id <notion-page-id or ticket URL> --dispatch   # no token: reads the ticket through the Notion MCP
notion-auto reply-latest --workspace /path/to/repo --page-id <notion-page-id> --body "Fix is implemented."
notion-auto reply-latest --workspace /path/to/repo --page-id <notion-page-id> --body-file ./reply.md --set-status "Done(Not released)"
notion-auto tickets      --workspace /path/to/repo
notion-auto tickets      --checkout
notion-auto tickets      --paths true
notion-auto done
notion-auto push         --message "Implement ticket changes"
notion-auto review       --mr-iid 42
notion-auto review-run   --mr-iid 42
notion-auto review-comment --mr-iid 42 --body "Consider X instead of Y"
notion-auto slack-review --check
notion-auto consume      notion-handoff-<slug>.md   # move a read handoff to the system trash
```

Always run/start/stop via `notion-auto` when validating toolkit behavior.

## Multi-Ticket Worktree Switching

When worktree mode is enabled (`NOTION_AGENT_WORKTREE_MODE=true`), switch active task worktrees with:

```bash
notion-auto tickets --checkout
```

Notes:

- `--workspace` is optional for `tickets`; when omitted, current repo/root workspace is auto-detected.
- `--checkout` opens an interactive selector and drops you into the selected worktree shell.
- `--checkout --run` same as above but also runs `NOTION_TICKETS_AFTER_CHECKOUT_COMMAND` (e.g. `npm run dev`).
- `--paths true` prints copy/paste `cd` commands for all active worktrees.
- `--prune` removes stale entries from `.notion/worktree-map.json` when the worktree folder no longer exists (also cleans related handoff aliases and runs `git worktree prune`).

If you manually deleted worktrees to free disk/memory, run:

```bash
notion-auto tickets --prune
```

Optional (recommended) for arrow-key selector UX:

```bash
sudo apt update
sudo apt install fzf
```

Without `fzf`, `--checkout` falls back to numeric selection.

### IDE-specific worktree directories

By default, worktrees are created inside the repo at `.notion/worktrees/` (works well with Cursor).

JetBrains IDEs (WebStorm, IntelliJ, etc.) do not reliably discover nested worktrees. Set your IDE in `.notion.local`:

```bash
NOTION_AGENT_IDE="webstorm"
```

With `NOTION_AGENT_IDE=webstorm`, new worktrees go to a sibling folder outside the repo: `../{repo-name}-worktrees/`. Cursor behavior is unchanged unless you set `NOTION_AGENT_IDE="cursor"` or an explicit override.

Optional per-IDE overrides:

```bash
NOTION_AGENT_WORKTREE_DIR_BY_IDE="cursor=.notion/worktrees,webstorm=../{repo}-worktrees"
```

`NOTION_AGENT_WORKTREE_DIR` still wins over both when you need a single explicit path.

Optional: run a command immediately after selecting a worktree (instead of opening a shell):

```bash
notion-auto tickets --checkout --after-checkout-command "npm run dev"
```

or configure once via env:

```bash
export NOTION_TICKETS_AFTER_CHECKOUT_COMMAND="npm run dev"
notion-auto tickets --checkout
```

Important:

- `NOTION_TICKETS_AFTER_CHECKOUT_COMMAND` is read from your shell environment (not from `.notion.local`).

Persist across sessions (bash):

```bash
echo 'export NOTION_TICKETS_AFTER_CHECKOUT_COMMAND="npm run dev"' >> ~/.bashrc
source ~/.bashrc
```

## Task Done Flow

When a ticket is finished, run from inside the worktree:

```bash
notion-auto done
```

This performs the full end-of-task handoff in one command:

1. verifies clean working tree (fails if uncommitted changes)
2. pushes current branch (`git push -u origin HEAD` when remote branch does not exist)
3. creates (or reuses) GitLab MR targeting `GITLAB_TARGET_BRANCH` (default `acceptance`)
4. ports the commits onto `<branch>-dev` and creates (or reuses) the MR into `dev` (see below)
5. uses the MR title and description passed with `--mr-title` and `--mr-description-file`. Agents write these with the `meetric-mr-create` skill; the toolkit no longer generates MR text and refuses to open a new MR without them.

GitLab auto-merge is **off**. Do not pass `--auto-merge true`. With `GITLAB_MR_WATCH=true`, `notion-auto mr-watch` merges the MR once it is approved (see below).

Dry-run first:

```bash
notion-auto done --dry-run true
```

Required env (add to project `.notion.local`):

- `GITLAB_TOKEN` — GitLab PAT (`glpat-...`) or OAuth2 token (from `glab auth login`); both are supported. GitLab makes the token owner the MR author.
- optional: `GITLAB_TARGET_BRANCH` (default: `acceptance`)
- optional: `GITLAB_MR_AUTHOR_ID` (refuse to open the MR when the token belongs to someone else)
- optional: `GITLAB_REMOTE` (default: `origin`)
- optional: `GITLAB_AUTO_MERGE` (default: `false`; leave it off)
- optional: `GITLAB_PROJECT_ID` (auto-inferred from git remote if omitted)
- optional: `GITLAB_API_URL` (auto-inferred from git remote, fallback `https://gitlab.com/api/v4`)

## Acceptance and dev: one MR each

Every ticket ships to both `acceptance` and `dev`. Ticket branches are cut from the latest `acceptance` (`NOTION_AGENT_GIT_BASE_BRANCH`, default `acceptance`). Intake fetches `origin/acceptance` and creates the ticket worktree from it. When the fix is committed, run from the ticket branch:

```bash
notion-auto done --mr-title "<title>" --mr-description-file .notion/mr-description.md --qa-file .notion/qa-instructions.md
```

The command:

1. checks the branch was cut from `acceptance` (it refuses a branch cut from `dev` or `main`)
2. checks the token belongs to `GITLAB_MR_AUTHOR_ID` (this team: Djordje), so he is the MR author
3. pushes the branch and opens (or reuses) the MR into `acceptance`
4. ports the ticket commits to `dev`: cuts `<branch>-dev` from the latest `dev` in a temporary worktree under `../<repo>-ports/`, cherry-picks the commits (`-x`), pushes, and opens (or reuses) the MR into `dev` with the same title and description
5. sets the MR creator as Assignee and assigns `GITLAB_REVIEWER_IDS` (this team: Goran and Stefan's GitLab user IDs) as reviewers on both MRs
6. leaves the Notion ticket `In progress` (set `NOTION_DEPLOYING_STATUS` or `--set-status` to change one)
7. registers the acceptance MR with `notion-auto mr-watch` when `GITLAB_MR_WATCH=true` (the dev port MR too only with `GITLAB_MR_WATCH_PORT_MRS=true`; otherwise it still gets the review fixes but is merged by hand) (`--watch false` skips it), together with the QA test steps from `--qa-file`. With mr-watch on, a new MR is refused without `--qa-file`.

Re-running `done` is safe: it pushes new commits, reuses both MRs, and cherry-picks only the commits the `-dev` branch does not have yet. If the cherry-pick conflicts, the command stops (the acceptance MR is already open) and prints the port worktree path. Resolve the conflict there, `git cherry-pick --continue`, and re-run `done`. If you fixed the port by committing your own change instead, re-run with `--accept-port-as-is true`. `--port false` skips the dev port. `notion-auto port` runs only the port step.

Add this to the target repo `.notion.local`:

```bash
NOTION_AGENT_GIT_BASE_BRANCH="acceptance"
GITLAB_TARGET_BRANCH="acceptance"
GITLAB_PORT_TARGETS="acceptance,dev"     # default; the base (acceptance) is skipped, so this ports to dev
GITLAB_REVIEWER_IDS="12345,67890"
GITLAB_MR_AUTHOR_ID="12345"
NOTION_CLEANUP_STATUS="Done(Not released)"
```

`GITLAB_ACCEPTANCE_REVIEWER_IDS` overrides the reviewers on the port MRs; it defaults to `GITLAB_REVIEWER_IDS`. `notion-auto push` ports the same way.

## Ticket agents: one background Claude session per ticket

With this on, a ticket that moves to the trigger status starts its own Claude Code session in the ticket worktree, so nobody opens a chat and attaches the handoff. It is off by default. In `.notion.local`:

```bash
NOTION_AGENT_COMMAND='notion-auto launch'
NOTION_AGENT_LAUNCH_MAX_PARALLEL="3"          # sessions working at once; the rest wait in a queue
NOTION_AGENT_LAUNCH_PERMISSION_MODE="auto"    # auto, acceptEdits, plan or manual
# NOTION_AGENT_LAUNCH_MODEL="opus"            # empty = your Claude default model
# NOTION_AGENT_LAUNCH_NOTIFY="false"          # no desktop notifications
```

Requirements: the Claude Code CLI signed in, `NOTION_AGENT_WORKTREE_MODE=true`, and the repository trusted (run `claude` in it once).

1. Intake runs `notion-auto launch` after it wrote the handoff; that starts `claude --bg` named after the ticket.
2. `claude agents` lists every session; open one with Enter, or run `claude attach <id>`. A session that needs you shows as blocked and does not use a slot.
3. The agent implements the ticket, then shows the MR title, description and QA steps and asks before shipping. The prompt tells it not to commit, push or write to Notion or GitLab before you confirm; this is an instruction, not a technical block.
4. A ticket triggered again continues its own session. If that session is working or has an open question, the new request waits until it is free.
5. Before the bridge removes a ticket worktree it stops the session. The conversation is kept.

The bridge starts queued tickets on each poll (`[launch]` in its output). Other commands: `notion-auto launch --list`, `notion-auto launch --drain`, `notion-auto launch --stop --page-id <id>`. State lives in `.notion/agent-sessions.json`. A start that fails five times is dropped with a notification; trigger the ticket again, or use its handoff as before.

## MR Watch: fix review threads, merge, report the deploy

`notion-auto mr-watch` follows every MR of ours into acceptance (and its dev port) until it is live. Reviewers comment on it; every 15 minutes the watcher checks it again, fixes their threads, and merges it once it is approved and green:

- **Which MRs**: the ones `done` or `push` registered, plus, at the start of every review pass, every other open MR you authored (`GITLAB_MR_AUTHOR_ID`, else the token's user) into `GITLAB_TARGET_BRANCH` or a port target (`dev`). That covers MRs opened by hand or with the meetric-mr-create skill. Drafts are skipped until they are marked ready. The ticket comes from the local intake files or, failing that, the Notion link in the MR description. A found MR into `dev` is treated like a port MR (merged, never touches the ticket). An existing `<branch>-dev` MR is kept in step with the review fixes; no new dev MR is opened. `GITLAB_MR_WATCH_DISCOVER=false` turns discovery off.
- **Review pass** (every 15 minutes): unresolved review threads go to an unattended agent (`GITLAB_MR_WATCH_AGENT`, default `claude`) in the ticket worktree. The agent edits and commits but never pushes or talks to GitLab. The watcher then pushes, cherry-picks the fix onto the `<branch>-dev` port MR, replies on each thread ("Fixed in <sha>" or the agent's reason for leaving it), and resolves the fixed threads. Threads the agent declines stay open for a person. An MR with no local worktree for its branch (opened elsewhere, or the worktree was removed) can still merge, but its threads need a person; the watcher looks for the worktree again on every pass. At most `GITLAB_MR_WATCH_MAX_FIX_ROUNDS` (5) rounds per MR. The dev port MR has no worktree, so threads opened on it need a person; reviewers should comment on the acceptance MR.
- **Merge**: when no thread is open, a reviewer approved after the last automatic fix, the pipeline passed, and GitLab reports the MR mergeable, the watcher merges it (`GITLAB_MR_WATCH_AUTO_MERGE=false` stops at "ready to merge"). With merging off and `SLACK_MERGE_REQUEST_USER_ID` set, the watcher then replies in the MR notifier's thread in `SLACK_REVIEW_CHANNEL_ID`, tagging that person: "MR !<iid> is approved, can you please merge it?" (`SLACK_MERGE_REQUEST_TEXT`). It asks once per head commit: a new push that gets approved again is asked for again. `SLACK_TOKEN` needs the `chat:write` scope; without it, or when the notifier message is not found, the watcher prints why and retries on the next pass. The acceptance and dev MRs are merged independently. Once the dev MR merges, it is no longer watched; it never comments on or changes the ticket.
- **Deploy pass** (every 15 minutes after the merge): once `GITLAB_DEPLOY_JOB_NAME` (default `deploy-<target>`) succeeded in a target-branch pipeline that contains the merge commit, the watcher comments on the Notion ticket (`NOTION_DEPLOYED_COMMENT`, mentioning `NOTION_DEPLOYED_MENTION_IDS`) and sets `NOTION_DEPLOYED_STATUS`. The comment tags QA (Ognjen) and has three parts: "Live on acceptance: <MR title>", **How to test on acceptance** (the steps the agent wrote to `.notion/qa-instructions.md` and passed with `--qa-file`; for MRs registered without it, the Verification / How to test section of the MR description), and **How to confirm** (`NOTION_QA_CONFIRM_TEXT`: reply "Confirmed on acceptance", or reply with what went wrong). The deploy job decides, not the pipeline status: a newer merge often cancels the rest of the pipeline after the deploy succeeded. The comment is posted through Claude Code and the Notion MCP (`NOTION_COMMENT_VIA=mcp`, the default), so it comes from your Notion account and the mention works without extra integration permissions; the exact comment text is passed through unchanged (log: `.notion/mr-watch/<iid>.comment.log`). If that fails, the integration token is the fallback (`NOTION_COMMENT_VIA=api` uses only the token; mentions then need the integration's "Read user information" capability). The ticket's comments are checked first, so a comment is never posted twice. It never moves a ticket backwards: if the ticket is already `Done(Not released)` or `Released`, or in a status outside `NOTION_STATUS_ORDER` (`Cancelled`, `Duplicate`), it posts nothing, leaves the status alone, and stops watching the MR. Notion is only read once the deploy job succeeded. Without `NOTION_API_TOKEN` (leave it unset) the status read, the status write and the duplicate-comment check go through Claude Code and the Notion MCP too (log: `.notion/mr-watch/<iid>.notion.log`). After setting the status it cleans up after the ticket like the bridge does on `NOTION_CLEANUP_STATUS`: intake files, the root handoff alias, and the ticket worktree when it is clean and pushed (`notion-auto cleanup --page-id <id>` does the same by hand). With no token the bridge can not poll, so run `notion-auto mr-watch` from cron.

```bash
GITLAB_MR_WATCH="true"
GITLAB_MR_WATCH_AGENT="claude"
GITLAB_MR_WATCH_REVIEW_INTERVAL_SECONDS="900"
GITLAB_MR_WATCH_DEPLOY_INTERVAL_SECONDS="900"
GITLAB_DEPLOY_JOB_NAME="nonprod-acceptance-deploy"
NOTION_DEPLOYED_STATUS="Done(Not released)"
NOTION_DEPLOYED_COMMENT="Live on acceptance"
# NOTION_QA_CONFIRM_TEXT="If it works as described, reply ... "
NOTION_DEPLOYED_MENTION_IDS="<Ognjen's Notion user id>"
```

The bridge (`notion-auto start`) runs the passes; output shows up prefixed with `[mr-watch]`. Without the bridge, use cron:

```bash
*/15 * * * * cd /path/to/repo && notion-auto mr-watch --phase review
*/15 * * * * cd /path/to/repo && notion-auto mr-watch --phase deploy
```

Other commands: `notion-auto mr-watch --list`, `notion-auto mr-watch --add --mr-iid <id>` (watch an MR opened another way), `--dry-run true`. State lives in `.notion/mr-watch.json`, agent logs in `.notion/mr-watch/<iid>.agent.log`.

The Claude agent runs with `--permission-mode acceptEdits` and a fixed tool list: file tools, `git status|diff|log|show|add|commit`, and `npx tsc|eslint|vitest run|jest`. `git push` and the GitLab/Notion MCP servers are blocked. Override with `GITLAB_MR_WATCH_AGENT_COMMAND`; the instructions are in `$MR_WATCH_PROMPT`, so pass `"$MR_WATCH_PROMPT"` rather than pasting the prompt into the command.

## Reviewer Push Flow

Use `notion-auto push` when your GitLab process requires another developer to review and merge:

```bash
notion-auto push --message "Implement ticket changes"
```

This command:

1. stages all tracked and untracked changes with `git add -A`
2. commits them (skips the commit if the worktree is already clean)
3. pushes the current branch
4. creates or reuses an MR targeting `GITLAB_TARGET_BRANCH` (default `acceptance`)
5. uses the `--mr-title` / `--mr-description-file` text (written per the `meetric-mr-create` skill); a new MR is refused without it
6. assigns the configured reviewers
7. sets the MR creator as the Assignee
8. ports the commits onto `<branch>-dev` with an MR into `dev`, like `done` (`--port false` skips it)
9. registers the MRs with `notion-auto mr-watch` when `GITLAB_MR_WATCH=true`

Configure the target repo's `.notion.local`:

```bash
GITLAB_TOKEN="glpat-..."
GITLAB_TARGET_BRANCH="acceptance"
GITLAB_REVIEWER_IDS="12345,67890"
# Optional fallback when --message is omitted:
# NOTION_PUSH_COMMIT_MESSAGE="Implement ticket changes"
```

Reviewer IDs are numeric GitLab user IDs. Find your ID under GitLab **Preferences → Account**, or obtain project member IDs through GitLab's project members page/API.

If `--message` and `NOTION_PUSH_COMMIT_MESSAGE` are both omitted, the command derives a message from the current branch name. Use `--dry-run true` to preview without committing, pushing, or creating the MR.

## GitLab Review Handoff

When someone assigns you as a reviewer, the polling bridge can write a review handoff the same way intake writes `@notion-handoff.md`. Keep `notion-auto start` running. The first poll baselines MRs already assigned to you; later new assignments trigger the flow.

Enable in the target repo `.notion.local`:

```bash
GITLAB_REVIEW_ON_ASSIGN="true"
```

That writes:

- `notion-review-<iid>.md` (attach this in a **new** Cursor chat; named aliases are not gitignored so Cursor `@` can see them, same as `notion-handoff-<slug>.md`)
- `notion-review.md` (stable alias for the latest review; gitignored like `notion-handoff.md`)
- `.notion/reviews/<iid>-<slug>.review.md`

To also start `cursor-agent` and let it post findings (no new chat, no pasted MR link):

```bash
GITLAB_REVIEW_ON_ASSIGN="true"
GITLAB_REVIEW_AUTO_DISPATCH="true"
GITLAB_REVIEW_AUTO_PUBLISH="true"
```

The agent follows `scripts/notion-review-auto-agent-rules.md`, which requires the `meetric-code-review` skill's review method and comment style. `GITLAB_REVIEW_AUTO_PUBLISH` counts as the reviewer's standing confirmation to post. The agent posts only real issues (through GitLab MCP, or `notion-auto review-comment`) and never approves or merges. If GitLab MCP or Notion MCP is unavailable, it posts nothing and reports an incomplete review. Interactive reviews from `@notion-review-<iid>.md` follow the same skill and ask before every GitLab write. Dispatch runs in the background so ticket polling is not blocked. Logs go to `.notion/reviews/<iid>.agent.log`.

To run unattended reviews with Claude Code instead of `cursor-agent`:

```bash
GITLAB_REVIEW_AGENT="claude"
```

One-time setup: add the MCP servers (`claude mcp add --transport http --scope user gitlab https://gitlab.com/api/v4/mcp` and the same for `notion https://mcp.notion.com/mcp`), sign in to both with `/mcp` in Claude Code, and install the skills with `./scripts/install.sh --claude` in `meetric-ai-skills`. The toolkit finds `claude` on PATH, in `~/.local/bin`, or inside the Cursor/VS Code extension (newest version). Claude runs headless (`claude -p`) with a fixed tool allowlist: read-only file tools, the `gitlab` and `notion` MCP servers (merging is blocked), `notion-auto review-comment`, and removing the root `notion-review-*` aliases.

Manual (no waiting for assign):

```bash
notion-auto review --mr-iid 42          # handoff only; discuss, then review-comment
notion-auto review-run --mr-iid 42      # write handoff + dispatch agent + post findings
```

Human-in-the-loop posting after a discuss-first review:

```bash
notion-auto review-comment --mr-iid 42 --body "Consider handling the empty list before mapping."
# optional inline:
# notion-auto review-comment --mr-iid 42 --path src/file.ts --line 18 --body "..."
```

This uses the same GitLab poll as ticket intake. A webhook is not required.

## Slack Review Watch: review when mentioned, approve when resolved

`notion-auto slack-review` watches the MR notifier channel in Slack and reviews an MR whenever you are mentioned on it. That covers the "New MR ready for review" and "Review requested" posts, and thread replies that ping you.

```bash
SLACK_REVIEW_WATCH="true"
SLACK_TOKEN="xoxp-..."                    # Slack user token with groups:history
SLACK_REVIEW_CHANNEL_ID="C0C6JLEGFFS"     # #project-reviews
SLACK_REVIEW_USER_ID="U0ARRFCKGRL"        # whose mentions trigger a review
GITLAB_REVIEW_AGENT="claude"
```

On each pass (the bridge runs one every `SLACK_REVIEW_INTERVAL_SECONDS`, default 60):

1. It reads new channel messages and thread replies that mention `SLACK_REVIEW_USER_ID`. A thread reply takes the MR link from its parent post.
2. It reviews the MR only if GitLab lists the `GITLAB_TOKEN` owner as a reviewer, the owner is not the author, and the MR is open and not a draft. The notifier also pings you in threads about your own MRs ("X left comments", "pipeline failed"). Those pings are ignored.
3. The first mention runs the unattended review (`review-run`, auto-publish). A later mention is a re-review: the agent checks each of your open threads against the new head, then replies and resolves it if fixed, or replies and leaves it open if not. It also posts any new findings. It never touches threads other people started. A mention with no new commits or comments since the last review is skipped.
4. It approves the MR (as the `GITLAB_TOKEN` owner) once all of these hold:
   - every thread on the MR is resolved, including other reviewers' threads
   - the last review covered the current head commit
   - that review ended with `REVIEW_RESULT: complete`
   - the head pipeline passed
   
   If the author pushes and no thread is open, it re-reviews the new head first. An incomplete or failed review is never approved; mention again, or run `--mr-url`, to retry.

The review agent never approves; the script does, and only on the conditions above. Set `SLACK_REVIEW_AUTO_APPROVE="false"` to stop at "ready to approve", or `SLACK_REVIEW_REQUIRE_PIPELINE="false"` to skip the pipeline check.

**Slack token.** A background process cannot use the Slack MCP connector, so the watcher needs its own token. Create an app at <https://api.slack.com/apps> (From scratch). Under **OAuth & Permissions → User Token Scopes**, add `groups:history` (for a private channel like `#project-reviews`) and `channels:history` (for a public channel). Install it to the workspace; an admin may have to approve. Then copy the **User OAuth Token** (`xoxp-...`). A user token reads the channel as you, so no bot has to join it. A bot token (`xoxb-...`) also works if the bot is invited to the channel.

```bash
notion-auto slack-review --check                 # Slack token, channel access, GitLab user
notion-auto slack-review --list                  # MRs being followed and their state
notion-auto slack-review --mr-url <mr url>       # review one MR now, as if you were mentioned
notion-auto slack-review --since-hours 8         # first pass only: also pick up earlier mentions
```

The first pass only records where to start, so older posts are not reviewed unless you pass `--since-hours`. Without the bridge, run it from cron: `* * * * * cd /path/to/repo && notion-auto slack-review`. State lives in `.notion/slack-review.json`, review logs in `.notion/slack-review/<project>-<iid>.log`. MRs from other GitLab projects are reviewed through the API and GitLab MCP; the agent runs in this workspace either way.

## Merge To Notion Status Sync

When enabled, the bridge can move a linked Notion ticket to `GITLAB_MERGED_NOTION_STATUS` as soon as its tracked MR merges. Keep it off while `GITLAB_MR_WATCH` is on: mr-watch sets the status after the deploy instead.

- reads tracked ticket branches from `.notion/worktree-map.json`
- checks GitLab for merged MRs to target branch (`acceptance` by default)
- updates ticket status in Notion using `NOTION_STATUS_PROPERTY`

Safety rules (important):

- **Off by default** (`GITLAB_STATUS_SYNC_ON_MERGE=false`)
- **One-shot**: after a ticket is synced or skipped, it is marked `mergeSyncCompleted` in the worktree map and never rewritten on later bridge restarts
- **Never regresses**: will not overwrite statuses at/after the merge target (e.g. `Released`)

Optional env:

- `GITLAB_STATUS_SYNC_ON_MERGE` (default: `false`)
- `GITLAB_MERGED_NOTION_STATUS` (default: `Done(Not released)`)
- `GITLAB_SYNC_INTERVAL_SECONDS` (default: `30`)
- `GITLAB_MERGE_SYNC_STATUS_ORDER` (pipe-separated earliest→latest ladder used to block regressions)

## Generated Files

Per workspace, the toolkit writes:

- `.notion/intake/<page>-<slug>-<timestamp>.prompt.md`
- `.notion/intake/<page>-<slug>-<timestamp>.context.json`
- `.notion/intake/assets/<page-id>/*` (downloaded ticket attachments when enabled)
- `.notion/handoffs/<branch-flat>.agent-handoff.md`
- `notion-handoff.md` (stable alias that always points to the latest handoff)
- `notion-handoff-<slug>.md` (named root alias; moved to the system trash by the agent with `notion-auto consume`, so remaining files = unconsumed tickets)
- `notion-review-<iid>.md` and `notion-review.md` (review handoffs when assigned on GitLab; moved to the system trash after consume; deleted after a successful `review-run`)
- `.notion/consumed/*` (only when `notion-auto consume` finds no usable system trash, e.g. `gio` is missing; safe to clear by hand)
- `.notion/reviews/<iid>-<slug>.review.md`
- `.notion/reviews/<iid>.agent.log` (when auto-dispatch runs in the background)
- `.notion/runtime.json`
- `.notion/bridge-state.json`
- `.notion/worktree-map.json` and `.notion/active-tickets.md` (when worktree mode is enabled)

When the polling bridge starts, it records the current status of every ticket in `.notion/bridge-state.json`. Intake runs only when a later poll observes a ticket move from another status into `NOTION_TRIGGER_STATUS`. Editing an already-triggered ticket, changing its assignee, or changing an unrelated property does not create another handoff or worktree.

On each intake, if Sprint is empty, the toolkit assigns the current sprint (`NOTION_CURRENT_SPRINT` or ISO-week auto-detect) and cascades that value to Sub-item pages so started work leaves the backlog.

When `NOTION_CLEANUP_ON_STATUS=true`, bridge automatically removes a ticket's intake files/assets when status becomes `NOTION_CLEANUP_STATUS` (default: `Done(Not released)`).

In Cursor Agent chat, attach the stable or named alias:

```text
@notion-handoff.md
# or
@notion-handoff-<slug>.md
```

After the agent has read the handoff and built context, it deletes that root alias. Archives under `.notion/handoffs/` stay. Remaining root `notion-handoff-*.md` / `notion-review-*.md` files mean work that has not been opened yet.

## Manual MCP Handoff (One-Step Trigger)

If you prefer manual triggering (instead of polling) but want the same easy `@notion-handoff.md` flow, use:

```bash
scripts/notion-mcp-handoff.sh \
  --workspace /path/to/repo \
  --ticket "https://www.notion.so/...or-page-id..."
```

This uses Cursor Agent with your installed Notion MCP server to fetch ticket content + discussions and writes a single handoff file. Default output is:

```text
/path/to/repo/notion-handoff.md
```

Optional flags:

```bash
scripts/notion-mcp-handoff.sh --ticket "<url-or-id>" --output ".notion/handoffs/notion-handoff.md"
scripts/notion-mcp-handoff.sh --ticket "<url-or-id>" --agent-bin "$HOME/.local/bin/cursor-agent"
scripts/notion-mcp-handoff.sh --ticket "<url-or-id>" --model composer-2.5
```

Minimum requirements for this mode:

- `cursor-agent` CLI installed and available on PATH (or pass `--agent-bin`).
- Notion MCP server installed in Cursor and authenticated.
- A Notion page URL or page ID.
- Write access to the target workspace for `notion-handoff.md`.

## Model selection (token cost)

Most toolkit commands talk directly to Notion or GitLab APIs and do **not** use LLM tokens (`notion-auto done`, `reply-latest`, polling bridge, intake fetch).

LLM tokens are spent when **cursor-agent** runs (intake dispatch, MCP handoff) and in your **IDE Agent chat** while working the ticket.

Configure a cheap model for script-driven agent calls in `.notion.local`:

```bash
# Default for intake dispatch (--model injected into NOTION_AGENT_COMMAND)
NOTION_AGENT_MODEL="composer-2.5"
# Optional override for notion-mcp-handoff.sh only
# NOTION_MCP_HANDOFF_MODEL="auto"
```

Set `NOTION_AGENT_MODEL=inherit` to skip injection and use the cursor-agent session default.

For in-chat work, keep your premium model for implementation. Copy `scripts/notion-ticket-agent-rules.md` to `.notion/agent-rules.md` — it instructs the agent to delegate Notion MCP and GitLab status checks to a cheap subagent (`composer-2.5` or `auto`).

## Notes About Notion Triggering

- This project uses **database polling** (`NOTION_DATABASE_ID`) instead of Monday-style webhook + tunnel orchestration.
- For Notion databases with multiple data sources, set `NOTION_DATA_SOURCE_ID` and `NOTION_API_VERSION="2025-09-03"` in `.notion.local`.
- Polling only evaluates pages with matching `NOTION_TRIGGER_STATUS`.
- Optional filters are supported via assignee IDs and routing key properties.
- No Notion-side webhook is required for the default flow.
- Optional multi-ticket mode via git worktrees: set `NOTION_AGENT_WORKTREE_MODE=true`.
- In worktree mode, cleanup on `NOTION_CLEANUP_STATUS` also updates `.notion/worktree-map.json` and `.notion/active-tickets.md`, and can auto-remove worktrees (`NOTION_AGENT_WORKTREE_AUTO_REMOVE_ON_CLEANUP=true`).

## Troubleshooting

See `SETUP_GUIDE.md` § Troubleshooting for common setup and runtime issues (status text mismatch, assignee filter, multi-data-source databases, GitLab token, etc.).
