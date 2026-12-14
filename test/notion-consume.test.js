import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { consumeAlias as consume, isRootAliasName } from '../scripts/notion-consume.js';

// Never touch the real trash: by default behave as if there is none.
const consumeAlias = (file, options) => consume(file, { trash: () => false, ...options });

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'notion-consume-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.notion'));
  return root;
}

const write = (root, name, body = 'body') => fs.writeFileSync(path.join(root, name), body);
const consumed = (root) => fs.readdirSync(path.join(root, '.notion/consumed'));

test('only root handoff names are accepted', () => {
  for (const name of ['notion-handoff.md', 'notion-handoff-a-b.md', 'notion-review.md', 'notion-review-42.md']) {
    assert.equal(isRootAliasName(name), true, name);
  }
  for (const name of ['', 'README.md', '.notion.local', 'notion-handoffs', 'notion-handoff-a.js']) {
    assert.equal(isRootAliasName(name), false, name);
  }
});

test('an absolute path is moved with its content kept', async (t) => {
  const root = workspace(t);
  write(root, 'notion-handoff-a.md', 'ticket');
  const { moved } = await consumeAlias(path.join(root, 'notion-handoff-a.md'), { cwd: os.tmpdir() });
  assert.equal(fs.existsSync(path.join(root, 'notion-handoff-a.md')), false);
  assert.equal(fs.readFileSync(moved[0].to, 'utf8'), 'ticket');
});

test('consuming the same name twice keeps both copies', async (t) => {
  const root = workspace(t);
  for (const body of ['one', 'two']) {
    write(root, 'notion-handoff-a.md', body);
    await consumeAlias('notion-handoff-a.md', { workspace: root });
  }
  assert.equal(consumed(root).length, 2);
});

test('a bare name inside a worktree resolves to the main checkout', async (t) => {
  const root = workspace(t);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  git('worktree', 'add', '-q', '.notion/worktrees/x', '-b', 'x');
  write(root, 'notion-handoff-a.md');
  await consumeAlias('notion-handoff-a.md', { cwd: path.join(root, '.notion/worktrees/x') });
  assert.equal(consumed(root).length, 1);
});

test('a missing file counts as already consumed', async (t) => {
  const root = workspace(t);
  const result = await consumeAlias('notion-handoff-gone.md', { workspace: root });
  assert.deepEqual(result.moved, []);
  assert.ok(result.missing);
});

test('other files, other directories and symlinks are refused', async (t) => {
  const root = workspace(t);
  write(root, 'README.md');
  await assert.rejects(consumeAlias('README.md', { workspace: root }), /Not a root handoff file/);
  fs.mkdirSync(path.join(root, 'sub'));
  write(root, 'sub/notion-handoff-a.md');
  await assert.rejects(consumeAlias('sub/notion-handoff-a.md', { workspace: root }), /Not a notion-auto workspace/);
  fs.symlinkSync(path.join(root, 'README.md'), path.join(root, 'notion-handoff-l.md'));
  await assert.rejects(consumeAlias('notion-handoff-l.md', { workspace: root }), /Not a regular file/);
});

test('notion-review.md moves along only when it is the same MR', async (t) => {
  const root = workspace(t);
  write(root, 'notion-review-1.md', '- **This file:** `notion-review-1.md`');
  write(root, 'notion-review-12.md', '- **This file:** `notion-review-12.md`');
  write(root, 'notion-review.md', '- **This file:** `notion-review-12.md`');
  assert.equal((await consumeAlias('notion-review-1.md', { workspace: root })).moved.length, 1);
  assert.equal((await consumeAlias('notion-review-12.md', { workspace: root })).moved.length, 2);
});

test('a trashed file is not also copied to .notion/consumed', async (t) => {
  const root = workspace(t);
  write(root, 'notion-handoff-a.md');
  const trash = (file) => {
    fs.renameSync(file, path.join(root, 'trashed.md'));
    return true;
  };
  const { moved } = await consumeAlias('notion-handoff-a.md', { workspace: root, trash });
  assert.equal(moved[0].to, 'system trash');
  assert.equal(fs.existsSync(path.join(root, '.notion/consumed')), false);
});

test('without a usable trash the file goes to .notion/consumed', async (t) => {
  const root = workspace(t);
  write(root, 'notion-handoff-a.md');
  await consumeAlias('notion-handoff-a.md', { workspace: root });
  assert.equal(consumed(root).length, 1);
});
