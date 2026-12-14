import test from 'node:test';
import assert from 'node:assert/strict';

import { extractTicketRefs, summarizeIntakeOutput } from '../scripts/notion-handoff.js';

test('extractTicketRefs finds every ticket in pasted text, once each, in order', () => {
  const pasted = [
    'https://app.notion.com/p/Compare-mode-shows-tracker-match-totals-42b9b3892704818bbcf7e6e1c2994516?pvs=4',
    '- also https://www.notion.so/devione/4369b389270481b3b8dbd0f7fa52a929, and',
    '42b9b389-2704-818b-bcf7-e6e1c2994516 (same as the first)',
    'https://gitlab.com/x/-/merge_requests/4346 is not a ticket',
  ].join('\n');
  assert.deepEqual(
    extractTicketRefs(pasted).map((entry) => entry.id),
    ['42b9b389-2704-818b-bcf7-e6e1c2994516', '4369b389-2704-81b3-b8db-d0f7fa52a929'],
  );
  assert.deepEqual(extractTicketRefs('nothing here'), []);
});

test('summarizeIntakeOutput picks the handoff, worktree and branch', () => {
  const output = [
    "\x1b[32mWorktree mode: created worktree '/repo/.notion/worktrees/4369-fix-x' for branch 'fix/x'.\x1b[0m",
    'Context file: /repo/.notion/worktrees/4369-fix-x/.notion/intake/4369-fix-x.context.json',
    'Stable handoff alias (@ this file in Cursor Agent): notion-handoff.md',
    'Root handoff alias (@ this file from root workspace): /repo/notion-handoff-fix-x.md',
    'Prepared git branch: fix/x (from origin/acceptance)',
  ].join('\n');
  assert.deepEqual(summarizeIntakeOutput(output), {
    rootHandoff: '/repo/notion-handoff-fix-x.md',
    handoff: 'notion-handoff.md',
    worktree: '/repo/.notion/worktrees/4369-fix-x',
    branch: 'fix/x',
    contextFile: '/repo/.notion/worktrees/4369-fix-x/.notion/intake/4369-fix-x.context.json',
  });
});
