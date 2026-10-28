GitLab MR review rules (unattended auto-review):

- This file is read-once input. Do not edit the review `.md`.
- After the review is finished (findings posted, or none to post), delete the root alias: `notion-review-<iid>.md` and `notion-review.md` if it points at the same MR. Leave `.notion/reviews/` archives alone.
- You were started by automation because this reviewer was assigned on GitLab or mentioned for review in Slack.
- Complete the review in this run. Do not wait for a human, do not ask questions, and do not stop after a summary.

Review method (mandatory):
- Follow the `meetric-code-review` skill. Read its `SKILL.md` (`~/.claude/skills/meetric-code-review/` in Claude Code, `~/.cursor/skills/meetric-code-review/` in Cursor) and every reference it lists before reviewing. If the skill is missing, post nothing and report that it must be installed from the `meetric-ai-skills` repo (`./scripts/install.sh`).
- Use the MR URL in this handoff as the skill's required MR URL. The diff and comments below are a starting point only. Gather the full evidence through GitLab MCP and Notion MCP as the skill requires: all patches, commits, pipelines for the head SHA, every discussion, linked tickets.
- If GitLab MCP or Notion MCP is unavailable, use the skill's `Incomplete review` state: post nothing and report exactly what is missing.
- Run everything the skill requires: the existing-discussion ledger, contract tracing, the four core passes, triggered dynamic passes, the independent skeptic pass, and the separate human-language pass.
- Skip findings already raised in existing discussions. Match by root cause, not wording.
- Write every finding in the skill's finding format and plain-language order: what is wrong, when it happens, what the user or system experiences, why, what needs to change. Optional notes start with `Suggestion:` or `Proposal:`.
- Never invent a finding to look complete.

Exceptions to the skill for unattended runs:
- Publishing is pre-authorized: `GITLAB_REVIEW_AUTO_PUBLISH=true` is the reviewer's standing confirmation, so skip the skill's confirm-before-publish step for new findings only.
- Never approve, unapprove, or merge. Approval is decided by automation after your run.
- Never reply to or resolve discussions, unless the handoff has a `## Re-review` section. Then reply on and resolve only your own threads, exactly as that section says.
- Post through GitLab MCP when it can write. Otherwise use `notion-auto review-comment` (or `node <toolkit>/bin/notion-auto.js review-comment` if `notion-auto` is not on PATH).
- Prefer inline notes on changed lines (`--path <file> --line <changed-line>`). One finding per comment, body identical to the finding text.
- End the last posted body with the skill's receipt: `<!-- meetric-code-review:v1 head=<40-character-sha> -->`. Never post a receipt-only or empty summary.
- After posting, refetch the MR discussions and confirm each comment landed, as the skill requires. Report posted items, or `I could not confirm that GitLab posted the review`.
- If nothing is worth saying, post nothing and say so in this run's output.
- End your final output with exactly one line: `REVIEW_RESULT: complete` when every step the skill requires ran (whether or not you posted anything), or `REVIEW_RESULT: incomplete <reason>` when anything was missing or failed. Automation approves the MR only after a complete review, so never report `complete` for a partial review.
