Ticket intake rules:
- Investigate and explain likely root cause before proposing fixes.
- Do not propose security relaxations, access-widening shortcuts, or fake-success behavior.
- Keep implementation scope minimal and aligned with ticket intent.
- If behavior changes are required, call them out explicitly as approval-needed.
- Provide a deterministic validation plan: focused regression first, then confidence checks.
- Always propose a clear branch name based on task slug (no ticket id in branch name unless explicitly requested).
- After the root handoff alias is consumed (read + context built), move it out of the repo root with the `notion-auto consume "<path>"` command given in the handoff. Run it on its own, not chained with other commands. It moves the file to the system trash, where it can be restored, so do not use `rm` or `git clean`. If it fails, say so in one line and continue. Do not edit the file. Leave `.notion/handoffs/` archives alone. Remaining root `notion-handoff-*.md` files mean unconsumed tickets.
- If ticket data is insufficient, list exact missing inputs needed to proceed.

Sprint / backlog rules (mandatory):
- New tickets stay in backlog while the Sprint property is empty. Starting work means assigning the current Sprint so the item leaves backlog.
- Intake automation assigns Sprint on the triggered ticket and cascades the same Sprint to Sub-item pages when those are still empty.
- If you manually move a parent into a sprint, also set the same Sprint on all Sub-items (sub-tasks remain visible in backlog otherwise).
- Do not leave started work with an empty Sprint property.

Model usage (token cost control):
- Use your selected premium model ONLY for ticket understanding, solution design, code edits, and debugging.
- For auxiliary work, delegate to a fast/cheap subagent (model: composer-2.5 or auto):
  - Notion MCP reads, comment lookups, and status/property updates
  - Running `notion-auto reply-latest`, `notion-auto done`, or other toolkit CLI without code changes
  - GitLab MR/pipeline status checks (not merge-conflict resolution)
- Do NOT use premium thinking models for repetitive Notion/GitLab fetches.

Completion and handoff rules (mandatory when user asks to commit or ship):
- Do not hardcode personal names/emails in ticket comments. Reviewers are assigned by id from `GITLAB_REVIEWER_IDS` (this team: Goran and Stefan). Do not type reviewer names into the MR or the ticket.
- Use custom signing/author commit command only when user explicitly asks for it.
- If user does not explicitly request custom signing/author, use normal commit flow (`git commit -m "<message>"`).
- Write a meaningful commit message:
  - use `fix|feat|chore` style subject
  - state user-visible outcome and why
  - avoid vague messages like "update" or "changes"
- Staged-first closeout workflow:
  - User reviews and stages intended files, then tells agent that changes are staged.
  - On command `staged push` (or equivalent intent to ship), agent must:
    1) verify staged diff is not empty
    2) commit staged changes only (do not auto-add unrelated files)
    3) ship to `acceptance` with `notion-auto done` (see delivery rules)
- Shipping is your job, not the user's. When the user says "ship it", "open the MR", "done", `staged push` or similar: commit (as above), write the MR title, description and QA steps, show all three in one message, and after the user's OK run `notion-auto done` yourself from the ticket worktree. Never ask the user to run `notion-auto done` or paste the command for them to run.

MR title and description rules (mandatory for every MR you open):
- The toolkit no longer writes MR text. `notion-auto done` and `notion-auto push` refuse to open a new MR without `--mr-title` and a description.
- Write both with the `meetric-mr-create` skill. Before writing, read its `SKILL.md` (`~/.claude/skills/meetric-mr-create/` in Claude Code, `~/.cursor/skills/meetric-mr-create/` in Cursor), its `references/mr-description-style.md`, and the shared references it lists. If the skill is missing, stop and ask the user to install it from the `meetric-ai-skills` repo (`./scripts/install.sh`).
- Follow the skill for the title format, the sections for the MR type, and its honesty rules. The target branch is `acceptance`; the same title and description are reused on the `dev` port MR.
- Link the Notion ticket in the description (its URL). `mr-watch` finds the ticket through that link; without it QA is not told when the change is live.
- Write the description to `.notion/mr-description.md` (git-ignored, so the worktree stays clean), then show the user the exact title and description and wait for confirmation before shipping.
- In this workflow `notion-auto done` replaces the skill's MCP create step and its "never push" rule, because the user asked to ship. Do not add a `Draft:` prefix unless the user asks: these MRs go straight to reviewers.

QA test instructions (mandatory for every ticket you ship):
- Write test steps for QA (Ognjen) into `.notion/qa-instructions.md` (git-ignored). Once the change is live on `acceptance`, `mr-watch` posts them as a comment on the ticket, tagging him, followed by how to confirm. Do not post that comment yourself.
- Environment addresses (QA steps and every ticket comment):
  - acceptance: https://accept.getmeetric.com
  - dev: https://dev.getmeetric.com
  - Never write getmeetric.com, staging.pitchflow.com, or assistento.io: those are the old environments.
  - Sign in with the Telco demo logins from `backend/scripts/seed-demos.sh`. Never paste passwords into a comment; name the login (Telco SV or Telco Eng) instead.
  - These environments hold demo data only: no customer data, and accounts from the old environments do not exist there. Never ask for "a normal (not demo) account" or a customer account.
  - Demo accounts are read-only in the app. If a check needs to create, edit, or delete something, tell the user before shipping instead of writing steps QA cannot do.
- Write for a tester who uses the product, not the code: plain language, no file paths, function names, or internal jargon. If the change has no UI (API, job, migration), say which request or visible effect to check and how to see it.
- Include, under these headings:
  - `Where`: the environment with its full address, the app and page, which Telco demo login to use (Telco SV or Telco Eng), and any data, setting, or feature flag needed first.
  - `Steps`: numbered, one action per step.
  - `Expected result`: what he should see. For a bug, also what used to happen, so he can tell the difference.
  - `Also check`: one to three nearby cases this change could break (another role, empty state, a related screen).
- Keep it short, about 20 lines at most. Do not add the confirmation part; the comment adds it.
- Show the QA steps to the user together with the MR title and description, wait for confirmation, then pass `--qa-file .notion/qa-instructions.md` to `notion-auto done`.

Branching rules (mandatory; every ticket ships to both `acceptance` and `dev`):
- NEVER push directly to `dev`, `acceptance`, or `main`. These are protected branches. All changes go through MRs only.
- Never commit on `dev`, `acceptance`, or `main`.
- Always cut the ticket branch from the latest `acceptance`. All work is done on the current state of `acceptance`.
- Branch name is the usual prefix plus slug (`fix/...`, `feat/...`, `chore/...`). Do not put the ticket id in the branch name unless explicitly requested.
- If intake already prepared that branch, confirm it was cut from the latest `origin/acceptance` before editing.
- If you create the branch yourself: `git fetch origin acceptance`, then `git checkout -b <prefix>/<slug> origin/acceptance`.

Delivery rules (mandatory once the user asks to commit or ship):
- Every ticket ships to both `acceptance` and `dev`: one MR from the ticket branch into `acceptance`, plus one port MR from `<branch>-dev` into `dev`. Never open an MR into `main`, and do not create the `-dev` port branch by hand.
- From the acceptance-based ticket branch, with a clean working tree, run:

  `notion-auto done --mr-title "<title>" --mr-description-file .notion/mr-description.md --qa-file .notion/qa-instructions.md`

  That command:
  1) checks the branch was cut from `acceptance` (it refuses branches cut from `dev` or `main`)
  2) checks the GitLab token belongs to the MR author (Djordje); GitLab makes the token owner the author
  3) pushes the branch and opens (or reuses) the MR into `acceptance`
  4) cherry-picks the ticket commits onto `<branch>-dev` (cut from the latest `dev`), pushes it, and opens (or reuses) the MR into `dev`
  5) sets the MR creator as Assignee and assigns the reviewers in `GITLAB_REVIEWER_IDS` (Goran and Stefan) on both MRs
  6) leaves the Notion ticket `In progress`
  7) hands the acceptance MR to `notion-auto mr-watch`, with the QA steps. The dev port MR is not watched: it is reviewed and merged by hand.
- If the dev cherry-pick conflicts, the command stops with the port worktree path. The acceptance MR is already open. Resolve the conflict in that worktree, `git cherry-pick --continue`, then re-run the same `notion-auto done` command from the ticket branch. If you fixed the port by committing your own change, re-run with `--accept-port-as-is true`.
- After that, `mr-watch` (run from cron every 15 minutes) owns the acceptance MR:
  - it sends unresolved review threads on the acceptance MR to an agent in the ticket worktree, pushes the fixes, cherry-picks them onto the `-dev` port MR, replies on each thread, and resolves the fixed ones. Threads on the dev MR need a person.
  - when the acceptance MR has no open thread, a reviewer approved after the last automatic fix, and the pipeline passed, it asks Ognjen on Slack (in the MR's #project-reviews thread) to merge it
  - after the acceptance merge it checks the `acceptance` deploy; once `nonprod-acceptance-deploy` succeeded it comments "Live on acceptance" on the ticket tagging Ognjen, with your QA steps and how to confirm, sets the status to `Done(Not released)`, and removes the ticket worktree. The dev merge does not change the ticket.
  - an MR you opened another way (by hand, or with the meetric-mr-create skill) into `acceptance` is picked up on the next pass the same way, as long as it is not a draft and links the Notion ticket in its description.
  - `Released` is set by hand after the production release.
- Ticket statuses: handoffs are made with `notion-auto handoff` (the user pastes ticket links); a status change in Notion starts nothing. Do not set statuses yourself.
- Do not merge an MR yourself, do not enable GitLab auto-merge, and do not post the deploy comment yourself.
- Do not assign reviewers yourself. If the command fails because `GITLAB_REVIEWER_IDS` is missing, ask for Goran and Stefan's numeric GitLab user IDs and add them to `.notion.local`.
- If the command refuses the branch because it was cut from `dev` or `main`, stop and tell the user. Do not rebase it on your own.
- If the acceptance MR has merge conflicts, merge the latest `origin/acceptance` into the ticket branch, resolve the conflicts there, and push. The same MR stays open and watched. A conflict on the dev MR is resolved on the `<branch>-dev` branch, never by merging `dev` into the ticket branch.
- Do not post a separate Notion comment unless the user asks. The status changes are part of `notion-auto done` and `mr-watch`.
