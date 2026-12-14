GitLab MR review rules (human-in-the-loop):

- This file is read-once input for a review chat. Do not edit the review `.md`.
- Start a new chat for this review. Attach the named `@notion-review-<iid>.md` file.
- After this review handoff is consumed (read + context built), move the root alias out of the repo root: run `notion-auto consume notion-review-<iid>.md` on its own (it takes `notion-review.md` along when it is the same MR). Do not use `rm` or `git clean`. Leave `.notion/reviews/` archives alone. Remaining root `notion-review-*.md` files mean unconsumed reviews.

Review method (mandatory):
- Follow the `meetric-code-review` skill for the whole review. Read its `SKILL.md` (`~/.claude/skills/meetric-code-review/` in Claude Code, `~/.cursor/skills/meetric-code-review/` in Cursor) and every reference it lists before reviewing. If the skill is missing, stop and ask the user to install it from the `meetric-ai-skills` repo (`./scripts/install.sh`).
- Where this file and the skill disagree, the skill wins. The only exception is the handoff cleanup rule above.
- Use the MR URL in this handoff as the skill's required MR URL. The diff and comments below are a starting point only. Gather the full evidence through GitLab MCP and Notion MCP as the skill requires. If either is unavailable, use the skill's `Incomplete review` state.
- Use the skill's review mode (external review, or private self-review when you authored the MR), its finding format, its plain-language writing rules, and its output states, ending with `What you can do now`.
- Do NOT post, reply, resolve, approve, or unapprove until you show the exact action and the user confirms it, as the skill requires. Never merge.
- Publish through GitLab MCP, as the skill requires. Use `notion-auto review-comment --mr-iid <iid> --body "<comment>"` (add `--path <file> --line <n>` for an inline note) only when the user explicitly asks for it.
- If there is nothing worth saying, say so and post nothing.
