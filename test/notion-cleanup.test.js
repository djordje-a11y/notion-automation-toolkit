import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

import { pageIdVariants } from '../scripts/notion-polling-bridge.js';

const BRIDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/notion-polling-bridge.js');
const DASHED = '2c49b389-2704-80aa-9e4f-d1f0c1e2a3b4';
const COMPACT = '2c49b389270480aa9e4fd1f0c1e2a3b4';

test('pageIdVariants gives the dashed and compact form of a page id', () => {
  assert.deepEqual(pageIdVariants(COMPACT), [DASHED, COMPACT]);
  assert.deepEqual(pageIdVariants(DASHED.toUpperCase()), [DASHED, COMPACT]);
  assert.deepEqual(pageIdVariants('not-an-id'), ['not-an-id']);
});

test('--cleanup-page-id runs without a Notion token and matches the compact id', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'notion-cleanup-'));
  try {
    await fs.writeFile(path.join(workspace, '.notion.local'), 'NOTION_AGENT_WORKTREE_MODE="false"\n');
    await fs.mkdir(path.join(workspace, '.notion/intake'), { recursive: true });
    await fs.writeFile(path.join(workspace, `.notion/intake/${DASHED}-prompt.md`), 'prompt');
    await fs.writeFile(path.join(workspace, '.notion/intake/other-ticket-prompt.md'), 'keep');
    await fs.writeFile(path.join(workspace, 'notion-handoff-fix-export.md'), 'handoff');
    await fs.writeFile(
      path.join(workspace, '.notion/handoff-alias-map.json'),
      JSON.stringify({ aliases: { [DASHED]: { aliasFile: 'notion-handoff-fix-export.md' } } }),
    );

    const env = { ...process.env };
    delete env.NOTION_API_TOKEN;
    delete env.NOTION_DATABASE_ID;
    const run = spawnSync('node', [BRIDGE, '--workspace', workspace, '--cleanup-page-id', COMPACT], {
      cwd: workspace,
      env,
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const intake = await fs.readdir(path.join(workspace, '.notion/intake'));
    assert.ok(intake.includes('other-ticket-prompt.md'), 'another ticket\'s intake file is kept');
    assert.ok(!intake.includes(`${DASHED}-prompt.md`), 'this ticket\'s intake file is removed');
    await assert.rejects(fs.access(path.join(workspace, 'notion-handoff-fix-export.md')));
    const aliases = JSON.parse(await fs.readFile(path.join(workspace, '.notion/handoff-alias-map.json'), 'utf8'));
    assert.deepEqual(aliases.aliases, {});
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
