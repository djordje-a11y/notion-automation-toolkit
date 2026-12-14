import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildConfig,
  buildPrompt,
  drainQueue,
  enqueue,
  forgetTicket,
  hasQueuedAgents,
  parseLaunchId,
  readState,
  sessionName,
  withLock,
} from '../scripts/notion-launch-agent.js';

// A stand-in for the claude CLI with the behaviour seen in 2.1.326.
function fakeClaude() {
  const agents = [];
  const calls = [];
  let next = 1;
  const add = (cwd) => {
    const id = `abc${String(next).padStart(5, '0')}`;
    next += 1;
    const agent = { id, sessionId: `${id}-session`, kind: 'background', cwd, pid: next, status: 'busy', state: 'working' };
    agents.push(agent);
    return agent;
  };
  const fake = { agents, calls, failStart: false, failStop: false };
  fake.run = async (binary, args, cwd) => {
    calls.push({ args, cwd });
    if (args[0] === 'agents') return { code: 0, stdout: JSON.stringify(agents), stderr: '' };
    if (args[0] === 'stop') {
      if (fake.failStop) return { code: 1, stdout: '', stderr: 'nope' };
      const agent = agents.find((entry) => entry.id === args[1]);
      if (agent) {
        delete agent.pid;
        agent.status = undefined;
        agent.state = 'done';
      }
      return { code: 0, stdout: `stopped ${args[1]}`, stderr: '' };
    }
    if (fake.failStart) return { code: 1, stdout: '', stderr: 'Workspace not trusted.' };
    const resumeAt = args.indexOf('--resume');
    let agent;
    if (resumeAt > -1) {
      const original = agents.find((entry) => entry.sessionId === args[resumeAt + 1]);
      agent = !original.pid && args.length === 4 ? original : add(cwd);
      Object.assign(agent, { pid: 99, status: 'busy', state: 'working' });
    } else {
      agent = add(cwd);
    }
    return { code: 0, stdout: `\x1b[1mbackgrounded\x1b[0m · ${agent.id} · name\n`, stderr: '' };
  };
  return fake;
}

function setup(t, overrides = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'notion-launch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claude = fakeClaude();
  const notes = [];
  const config = {
    root,
    claudeBin: 'claude',
    model: '',
    permissionMode: 'auto',
    maxParallel: 3,
    notify: (title) => notes.push(title),
    run: claude.run,
    ...overrides,
  };
  const ticket = async (pageId) => {
    const worktree = path.join(root, pageId);
    fs.mkdirSync(worktree, { recursive: true });
    await enqueue(root, { pageId, title: `Ticket ${pageId}`, worktree, handoff: path.join(worktree, 'h.md') });
  };
  const starts = () => claude.calls.filter((call) => call.args[0] === '--bg');
  return { root, claude, notes, config, ticket, starts };
}

test('a ticket starts one session in its worktree', async (t) => {
  const { root, config, ticket, starts, notes } = setup(t);
  await ticket('p1');
  assert.equal(hasQueuedAgents(root), true);
  await drainQueue(config);
  assert.equal(starts().length, 1);
  assert.equal(starts()[0].cwd, path.join(root, 'p1'));
  assert.deepEqual(starts()[0].args.slice(0, 5), ['--bg', '--name', 'Ticket p1', '--permission-mode', 'auto']);
  assert.equal(readState(root).sessions.p1.id, 'abc00001');
  assert.equal(hasQueuedAgents(root), false);
  assert.deepEqual(notes, ['Ticket agent started']);
});

test('only working sessions use a slot', async (t) => {
  const { root, claude, config, ticket, starts } = setup(t, { maxParallel: 2 });
  for (const id of ['p1', 'p2', 'p3']) await ticket(id);
  await drainQueue(config);
  assert.equal(starts().length, 2);
  assert.deepEqual(readState(root).queue.map((item) => item.pageId), ['p3']);
  await drainQueue(config);
  assert.equal(starts().length, 2);
  Object.assign(claude.agents[0], { status: 'idle', state: 'blocked' });
  await drainQueue(config);
  assert.equal(starts().length, 3);
  assert.equal(hasQueuedAgents(root), false);
});

test('a re-trigger stops and continues the same session without flags', async (t) => {
  const { root, claude, config, ticket, starts } = setup(t);
  await ticket('p1');
  await drainQueue(config);
  Object.assign(claude.agents[0], { status: 'idle', state: 'done' });
  await ticket('p1');
  await drainQueue(config);
  assert.equal(claude.agents.length, 1);
  const { args } = starts()[1];
  assert.deepEqual(args.slice(0, 3), ['--bg', '--resume', 'abc00001-session']);
  assert.equal(args.length, 4);
  assert.equal(readState(root).sessions.p1.id, 'abc00001');
});

test('a re-trigger waits while the session works or has an open question', async (t) => {
  const { root, claude, config, ticket, starts, notes } = setup(t);
  await ticket('p1');
  await drainQueue(config);
  await ticket('p1');
  await drainQueue(config);
  Object.assign(claude.agents[0], { status: 'waiting', state: 'blocked' });
  await drainQueue(config);
  await drainQueue(config);
  assert.equal(starts().length, 1);
  assert.equal(readState(root).queue.length, 1);
  assert.equal(notes.filter((note) => note === 'Ticket agent needs an answer').length, 1);
});

test('a session removed in claude agents is replaced by a new one', async (t) => {
  const { claude, config, ticket, starts } = setup(t);
  await ticket('p1');
  await drainQueue(config);
  claude.agents.length = 0;
  await ticket('p1');
  await drainQueue(config);
  assert.equal(starts()[1].args.includes('--resume'), false);
});

test('a failed start stays queued and is dropped after five attempts', async (t) => {
  const { root, claude, config, ticket, starts } = setup(t);
  claude.failStart = true;
  await ticket('p1');
  await drainQueue(config);
  assert.equal(readState(root).queue[0].attempts, 1);
  for (let i = 0; i < 6; i += 1) await drainQueue(config);
  assert.equal(starts().length, 5);
  assert.equal(hasQueuedAgents(root), false);
});

test('a queued ticket whose worktree is gone is dropped', async (t) => {
  const { root, config, ticket, starts } = setup(t);
  await ticket('p1');
  fs.rmSync(path.join(root, 'p1'), { recursive: true });
  await drainQueue(config);
  assert.equal(starts().length, 0);
  assert.equal(hasQueuedAgents(root), false);
});

test('overlapping drains start a ticket once', async (t) => {
  const { config, ticket, starts } = setup(t);
  await ticket('p1');
  await Promise.all([drainQueue(config), drainQueue(config)]);
  assert.equal(starts().length, 1);
});

test('the lock is released after an error', async (t) => {
  const { root } = setup(t);
  await assert.rejects(withLock(root, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await withLock(root, async () => 'ok'), 'ok');
});

test('cleanup stops and forgets the ticket session', async (t) => {
  const { root, claude, config, ticket } = setup(t);
  assert.equal(await forgetTicket(config, 'p1'), '');
  await ticket('p1');
  await drainQueue(config);
  assert.equal(await forgetTicket(config, 'p1'), 'abc00001');
  assert.equal(claude.agents[0].pid, undefined);
  assert.deepEqual(readState(root), { sessions: {}, queue: [] });
});

test('cleanup refuses while the session cannot be stopped', async (t) => {
  const { root, claude, config, ticket } = setup(t);
  await ticket('p1');
  await drainQueue(config);
  claude.failStop = true;
  await assert.rejects(forgetTicket(config, 'p1'), /could not stop/);
  assert.ok(readState(root).sessions.p1);
});

test('names, ids and prompts', () => {
  assert.equal(sessionName('--dangerously\n  do it', 'x'), 'dangerously do it');
  assert.equal(sessionName('', '4019b389-2704'), 'ticket 4019b389');
  assert.equal(parseLaunchId('Starting background service…\nbackgrounded · a8034c7f · spawn-test\n'), 'a8034c7f');
  assert.equal(parseLaunchId('Workspace not trusted.'), '');
  for (const retrigger of [false, true]) {
    const prompt = buildPrompt({ title: 'T', handoff: '/w/h.md', retrigger });
    assert.match(prompt, /\/w\/h\.md/);
    assert.match(prompt, /until the user confirms/);
    assert.equal(prompt.startsWith('-'), false);
  }
});

test('settings come from .notion.local and bypassPermissions is refused', (t) => {
  const { root } = setup(t);
  const file = path.join(root, '.notion.local');
  fs.writeFileSync(file, 'NOTION_AGENT_LAUNCH_MAX_PARALLEL="2"\nNOTION_AGENT_LAUNCH_MODEL=\'sonnet\'\n');
  const config = buildConfig(root);
  assert.equal(config.maxParallel, 2);
  assert.equal(config.model, 'sonnet');
  assert.equal(config.permissionMode, 'auto');
  fs.writeFileSync(file, 'NOTION_AGENT_LAUNCH_PERMISSION_MODE="bypassPermissions"\n');
  assert.throws(() => buildConfig(root), /must be one of/);
});
