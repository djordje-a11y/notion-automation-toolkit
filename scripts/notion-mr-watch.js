#!/usr/bin/env node
/**
 * notion mr-watch
 *
 * Follows our own MRs until they are live. MRs opened by `notion-auto done` / `notion-auto push`
 * are registered at creation; with GITLAB_MR_WATCH_DISCOVER (default true) every review pass
 * also picks up the author's other open, non-draft MRs into GITLAB_TARGET_BRANCH and the port
 * targets (GITLAB_PORT_TARGETS, default dev), so an MR opened by hand is followed the same way.
 * - review phase (bridge runs it every GITLAB_MR_WATCH_REVIEW_INTERVAL_SECONDS, default 15 min):
 *   unresolved review threads go to an unattended agent in the ticket worktree; the watcher
 *   pushes its commits, replies on each thread, and resolves the fixed ones. When the MR has
 *   port MRs (`<branch>-dev` opened by `notion-auto done`), the fixes are cherry-picked onto
 *   them too. Once no thread is open, a reviewer approved (after the last fix push), and GitLab
 *   reports the MR mergeable, the MR is merged.
 * - deploy phase (default every 15 min): once a successful target-branch pipeline that contains
 *   the merge commit has run the deploy job, comment on the Notion ticket mentioning
 *   NOTION_DEPLOYED_MENTION_IDS (QA) with the test steps written at `done` time (--qa-file;
 *   fallback: the MR description's Verification section) and how to confirm, then set the
 *   ticket to NOTION_DEPLOYED_STATUS (default
 *   "Done(Not released)"). Port MRs (notifyDeploy: false) are merged the same way but never
 *   comment or change the ticket status; only the acceptance deploy does.
 *
 * State lives in .notion/mr-watch.json; a lock file keeps passes from overlapping.
 */

import process from 'process';
import path from 'path';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { resolveTicketContext } from './notion-mr-description.js';
import { runPort } from './notion-port.js';
import { resolveClaudeBinary } from './notion-mcp.js';

export const MR_WATCH_STATE_FILE = '.notion/mr-watch.json';
const MR_WATCH_LOCK_FILE = '.notion/mr-watch.lock';
const MR_WATCH_DIR = '.notion/mr-watch';
const DEFAULT_GIT_REMOTE = 'origin';
const DEFAULT_TARGET_BRANCH = 'acceptance';
const DEFAULT_GITLAB_API_URL = 'https://gitlab.com/api/v4';
const DEFAULT_NOTION_API_URL = 'https://api.notion.com/v1';
const DEFAULT_NOTION_API_VERSION = '2022-06-28';
const DEFAULT_SLACK_API_URL = 'https://slack.com/api';
const DEFAULT_MERGE_REQUEST_TEXT = 'is approved, can you please merge it?';
const DEFAULT_LOCAL_ENV_FILES = ['.notion.local', '.env.local', 'scripts/.notion.local'];
const DEFAULT_AGENT = 'claude';
const DEFAULT_MAX_FIX_ROUNDS = 5;
const DEFAULT_AGENT_TIMEOUT_MINUTES = 30;
const DEFAULT_DEPLOYED_STATUS = 'Done(Not released)';
const DEFAULT_DEPLOYED_COMMENT = 'Live on acceptance';
const DEFAULT_QA_CONFIRM_TEXT =
  'If it works as described, reply to this comment with "Confirmed on acceptance". ' +
  'If it does not, reply with what you did and what you saw (account, steps, screenshot or video) so it can be picked up again.';
const NOTION_TEXT_CHUNK = 1900;
// MR description headings that hold test steps, used when no QA file was found. Headings written
// for a tester win over Verification/Testing, which in our MR format hold developer evidence and
// come first; those are used only when the description has no tester section.
const QA_STEPS_HEADING_PATTERN = /^(how to test|test plan|qa|how to verify|manual testing)\b/i;
const QA_FALLBACK_HEADING_PATTERN = /^(verification|testing)\b/i;
// QA steps written at ship time, read from the ticket worktree for MRs registered without --qa-file.
const WORKTREE_QA_FILE = '.notion/qa-instructions.md';
const AGENTS = new Set(['cursor', 'claude']);
const PHASES = new Set(['review', 'deploy', 'all']);

const FIX_AGENT_PROMPT =
  'Read $MR_WATCH_THREADS_FILE. It lists unresolved GitLab review threads on merge request !$MR_WATCH_MR_IID (branch $MR_WATCH_BRANCH). ' +
  'For each thread: if the reviewer asks for a valid change, make the smallest code change in this worktree that addresses it; ' +
  'if the request is wrong, unclear, or needs a product decision, change nothing for it. ' +
  'Run only the focused checks that cover your change. Commit your changes with a conventional message (fix: ..., refactor: ...). ' +
  'Do not push, do not talk to GitLab or Notion, and do not touch unrelated code. ' +
  'Finally write JSON to $MR_WATCH_RESULT_FILE: {"threads":[{"id":"<thread id>","status":"fixed"|"not_fixed","reply":"<one or two plain sentences for the reviewer>"}]} with one entry per thread.';
// The prompt reaches the agent through $MR_WATCH_PROMPT, never pasted into the command: its JSON
// example holds double quotes and `<thread id>`, which bash would read as a redirect.
const DEFAULT_CURSOR_FIX_COMMAND = 'cursor-agent --force --print --trust --workspace "$PWD" "$MR_WATCH_PROMPT"';
const DEFAULT_CLAUDE_FIX_COMMAND = [
  '"$MR_WATCH_CLAUDE_BIN" -p "$MR_WATCH_PROMPT"',
  '--permission-mode acceptEdits',
  '--allowedTools "Read" "Edit" "Write" "Glob" "Grep" "Skill"',
  '"Bash(git status:*)" "Bash(git diff:*)" "Bash(git log:*)" "Bash(git show:*)" "Bash(git add:*)" "Bash(git commit:*)"',
  '"Bash(npx tsc:*)" "Bash(npx eslint:*)" "Bash(npx vitest run:*)" "Bash(npx jest:*)"',
  '--disallowedTools "Bash(git push:*)" "mcp__gitlab" "mcp__notion"',
].join(' ');

const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
};

function print(message, color = '') {
  // eslint-disable-next-line no-console
  console.log(`${color}${message}${colors.reset}`);
}

function fail(message) {
  throw new Error(message);
}

function normalize(value) {
  return String(value || '').trim().toLowerCase();
}

function parseBoolean(value, fallback = false) {
  const normalized = normalize(value);
  if (!normalized) return fallback;
  if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false;
  return fallback;
}

function parseInteger(value, fallback) {
  const parsed = Number.parseInt(String(value || '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseArgs(argv = process.argv) {
  const args = { _: [] };
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const eqIndex = token.indexOf('=');
    if (eqIndex > 2) {
      args[token.slice(2, eqIndex)] = token.slice(eqIndex + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
      continue;
    }
    args[key] = next;
    i += 1;
  }
  return args;
}

function getOptionalArg(args, key, fallback = '') {
  const value = args[key] === true ? '' : String(args[key] || '').trim();
  return value || fallback;
}

function resolveWorkspace(argv = process.argv) {
  const args = parseArgs(argv);
  const selected =
    getOptionalArg(args, 'workspace') ||
    String(process.env.NOTION_TOOLKIT_WORKSPACE || process.env.NOTION_WORKSPACE || '').trim();
  if (!selected) return process.cwd();
  return path.isAbsolute(selected) ? selected : path.resolve(process.cwd(), selected);
}

async function runCommandCapture(binary, args, options = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(binary, args, {
      cwd: options.cwd || process.cwd(),
      env: options.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.stdout) child.stdout.on('data', (chunk) => (stdout += String(chunk || '')));
    if (child.stderr) child.stderr.on('data', (chunk) => (stderr += String(chunk || '')));
    child.on('error', reject);
    child.on('exit', (code, signal) =>
      resolve({ code: Number(code || 0), signal: signal || '', stdout, stderr }),
    );
  });
}

async function runGit(args, cwd) {
  const result = await runCommandCapture('git', args, { cwd });
  if (result.signal) fail(`git ${args.join(' ')} terminated by signal ${result.signal}`);
  if (result.code !== 0) {
    const details = String(result.stderr || result.stdout || '').trim();
    fail(`git ${args.join(' ')} failed: ${details || `exit code ${result.code}`}`);
  }
  return String(result.stdout || '').trim();
}

async function resolveRootWorkspace(cwd) {
  const result = await runCommandCapture('git', ['rev-parse', '--git-common-dir'], { cwd }).catch(
    () => null,
  );
  if (!result || result.code !== 0) return cwd;
  const raw = String(result.stdout || '').trim();
  if (!raw) return cwd;
  const commonDir = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
  return path.resolve(commonDir, '..');
}

function stripOptionalQuotes(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/\\n/g, '\n');
  return raw.replace(/\s+#.*$/, '').trim();
}

function parseEnvText(content) {
  const entries = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = normalized.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = normalized.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    entries[key] = stripOptionalQuotes(normalized.slice(eqIndex + 1));
  }
  return entries;
}

const ENV_KEYS = [
  'GITLAB_TOKEN',
  'GITLAB_PROJECT_ID',
  'GITLAB_API_URL',
  'GITLAB_TARGET_BRANCH',
  'GITLAB_REMOTE',
  'GITLAB_REVIEW_AGENT',
  'GITLAB_REVIEW_CLAUDE_BIN',
  'GITLAB_MR_WATCH_AGENT',
  'GITLAB_MR_WATCH_AGENT_COMMAND',
  'GITLAB_MR_WATCH_MAX_FIX_ROUNDS',
  'GITLAB_MR_WATCH_AGENT_TIMEOUT_MINUTES',
  'GITLAB_MR_WATCH_RESOLVE_FIXED',
  'GITLAB_MR_WATCH_AUTO_MERGE',
  'GITLAB_DEPLOY_JOB_NAME',
  'GITLAB_REVIEWER_IDS',
  'GITLAB_MR_WATCH_DISCOVER',
  'NOTION_COMMENT_VIA',
  'NOTION_MCP_COMMENT_TOOL',
  'NOTION_COMMENT_TIMEOUT_MINUTES',
  'GITLAB_MR_AUTHOR_ID',
  'GITLAB_PORT_TARGETS',
  'NOTION_AGENT_GIT_REMOTE',
  'NOTION_API_TOKEN',
  'NOTION_API_URL',
  'NOTION_API_VERSION',
  'NOTION_STATUS_PROPERTY',
  'NOTION_DEPLOYED_STATUS',
  'NOTION_STATUS_ORDER',
  'GITLAB_MERGE_SYNC_STATUS_ORDER',
  'NOTION_DEPLOYED_COMMENT',
  'NOTION_QA_CONFIRM_TEXT',
  'NOTION_DEPLOYED_MENTION_IDS',
  'SLACK_TOKEN',
  'SLACK_API_URL',
  'SLACK_REVIEW_CHANNEL_ID',
  'SLACK_MERGE_REQUEST_USER_ID',
  'SLACK_MERGE_REQUEST_TEXT',
];

async function loadLocalEnv(args, workspace, rootWorkspace) {
  const explicit = getOptionalArg(args, 'env-file');
  const candidates = [
    explicit ? (path.isAbsolute(explicit) ? explicit : path.resolve(workspace, explicit)) : '',
    ...DEFAULT_LOCAL_ENV_FILES.map((file) => path.resolve(workspace, file)),
    ...DEFAULT_LOCAL_ENV_FILES.map((file) => path.resolve(rootWorkspace, file)),
  ];
  const values = {};
  let source = '';
  for (const candidate of [...new Set(candidates.filter(Boolean))]) {
    let content = '';
    try {
      content = await fs.readFile(candidate, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseEnvText(content);
    if (!source && ENV_KEYS.some((key) => parsed[key])) source = candidate;
    for (const key of ENV_KEYS) {
      if (!values[key] && parsed[key]) values[key] = parsed[key];
    }
  }
  return { values, source };
}

function parseGitlabProjectPath(remoteUrl) {
  const sshMatch = String(remoteUrl || '').trim().match(/^[^@]+@([^:]+):(.+)$/);
  if (sshMatch) return String(sshMatch[2] || '').replace(/\.git$/i, '').trim();
  try {
    return new URL(remoteUrl).pathname.replace(/^\/+/, '').replace(/\.git$/i, '').trim();
  } catch {
    return '';
  }
}

function inferGitlabApiUrl(remoteUrl) {
  const sshMatch = String(remoteUrl || '').trim().match(/^[^@]+@([^:]+):(.+)$/);
  if (sshMatch) return `https://${String(sshMatch[1] || '').trim()}/api/v4`;
  try {
    const url = new URL(remoteUrl);
    return `${url.protocol}//${url.host}/api/v4`;
  } catch {
    return DEFAULT_GITLAB_API_URL;
  }
}

function buildGitlabAuthHeader(token) {
  return token.startsWith('glpat-')
    ? { 'PRIVATE-TOKEN': token }
    : { Authorization: `Bearer ${token}` };
}

async function gitlabRequest(config, endpointPath, { method = 'GET', body = null } = {}) {
  const response = await fetch(`${config.gitlabApiUrl}${endpointPath}`, {
    method,
    headers: {
      ...buildGitlabAuthHeader(config.gitlabToken),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message = payload?.message
      ? typeof payload.message === 'string'
        ? payload.message
        : JSON.stringify(payload.message)
      : payload?.error || `HTTP ${response.status}`;
    fail(`GitLab API request failed: ${String(message).slice(0, 500)}`);
  }
  return payload || {};
}

async function gitlabRequestAll(config, endpointPath) {
  const results = [];
  const separator = endpointPath.includes('?') ? '&' : '?';
  for (let page = 1; page <= 20; page += 1) {
    const batch = await gitlabRequest(config, `${endpointPath}${separator}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) break;
    results.push(...batch);
    if (batch.length < 100) break;
  }
  return results;
}

async function notionRequest(config, endpointPath, { method = 'GET', body = null } = {}) {
  const response = await fetch(`${config.notionApiUrl}${endpointPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.notionToken}`,
      'Notion-Version': config.notionApiVersion,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message = payload?.message
      ? typeof payload.message === 'string'
        ? payload.message
        : JSON.stringify(payload.message)
      : payload?.error || `HTTP ${response.status}`;
    fail(`Notion API request failed: ${String(message).slice(0, 500)}`);
  }
  return payload || {};
}

async function readJsonFileSafe(filePath, fallbackValue) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return fallbackValue;
  }
}

async function writeJsonFile(filePath, payload) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

async function readWatchState(rootWorkspace) {
  const state = await readJsonFileSafe(path.join(rootWorkspace, MR_WATCH_STATE_FILE), { mrs: {} });
  return state?.mrs && typeof state.mrs === 'object' ? state : { mrs: {} };
}

async function writeWatchState(rootWorkspace, state) {
  await writeJsonFile(path.join(rootWorkspace, MR_WATCH_STATE_FILE), {
    ...state,
    updatedAt: new Date().toISOString(),
  });
}

// Called by done/push once the MR is open. Re-registering an MR keeps its history.
export async function registerWatchedMr(rootWorkspace, entry) {
  const iid = String(entry?.iid || '').trim();
  if (!iid) return null;
  const state = await readWatchState(rootWorkspace);
  const previous = state.mrs[iid] || {};
  const next = {
    phase: 'review',
    fixRounds: 0,
    handledNotes: {},
    registeredAt: new Date().toISOString(),
    ...previous,
    ...Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== '' && value != null)),
    iid,
  };
  if (previous.phase === 'closed') next.phase = 'review';
  state.mrs[iid] = next;
  await writeWatchState(rootWorkspace, state);
  return next;
}

// Port MRs (`<branch>-dev`) are merged once approved but never report a deploy:
// the ticket status follows the MR into the target branch (acceptance) only.
export async function registerPortMrs(rootWorkspace, ports, { pageId = '', title = '' } = {}) {
  const entries = [];
  for (const port of Array.isArray(ports) ? ports : []) {
    if (!port?.mrIid) continue;
    const entry = await registerWatchedMr(rootWorkspace, {
      iid: port.mrIid,
      url: port.mrUrl,
      title,
      branch: port.portBranch,
      targetBranch: port.targetBranch,
      pageId,
      notifyDeploy: false,
    });
    if (entry) entries.push(entry);
  }
  return entries;
}

// What a pass changed on an entry (compared with its copy from the start of the pass), applied to
// the entry as saved now. A registration made while the pass ran (`--add`, `done`) keeps its
// fields: a pass never writes back fields it did not change.
export function mergeEntryChanges(before, after, saved) {
  const merged = { ...(saved || before || {}) };
  for (const key of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) {
    const was = JSON.stringify(before?.[key]);
    const now = JSON.stringify(after?.[key]);
    if (was === now) continue;
    if (after && Object.prototype.hasOwnProperty.call(after, key)) merged[key] = after[key];
    else delete merged[key];
  }
  return merged;
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function acquireLock(rootWorkspace) {
  const lockPath = path.join(rootWorkspace, MR_WATCH_LOCK_FILE);
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.writeFile(lockPath, String(process.pid), { flag: 'wx' });
      return lockPath;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const holder = Number.parseInt(await fs.readFile(lockPath, 'utf8').catch(() => ''), 10);
      if (isProcessAlive(holder)) return '';
      await fs.unlink(lockPath).catch(() => {});
    }
  }
  return '';
}

function shortSha(sha) {
  return String(sha || '').slice(0, 9);
}

// A thread counts when it has at least one resolvable (non-system) note.
function summarizeThread(discussion) {
  const notes = (discussion?.notes || []).filter((note) => !note.system);
  const resolvable = notes.filter((note) => note.resolvable);
  if (resolvable.length === 0) return null;
  return {
    id: String(discussion.id),
    resolved: resolvable.every((note) => note.resolved),
    notes,
    last: notes[notes.length - 1],
  };
}

function threadForAgent(thread) {
  const position = thread.notes[0]?.position || null;
  return {
    id: thread.id,
    file: position ? position.new_path || position.old_path || null : null,
    line: position ? position.new_line || position.old_line || null : null,
    notes: thread.notes.map((note) => ({
      author: note.author?.username || '',
      createdAt: note.created_at,
      body: note.body,
    })),
  };
}

function latestApprovalAt(discussions, meId) {
  let latest = '';
  for (const discussion of discussions) {
    for (const note of discussion?.notes || []) {
      if (!note.system || Number(note.author?.id) === meId) continue;
      if (!/^approved this merge request/i.test(String(note.body || '').trim())) continue;
      if (String(note.created_at) > latest) latest = String(note.created_at);
    }
  }
  return latest;
}

async function pathExists(target) {
  if (!String(target || '').trim()) return false;
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function prepareWorktree(entry, config) {
  // The recorded worktree may be missing (MR found on GitLab) or removed since; a worktree on the
  // MR branch made later (e.g. `notion-auto tickets --checkout`) is picked up here.
  if (entry.notifyDeploy !== false && entry.branch && !(await pathExists(entry.worktreePath))) {
    const found = await findWorktreeForBranch(config.rootWorkspace, entry.branch);
    if (found) entry.worktreePath = found;
  }
  const worktree = String(entry.worktreePath || '').trim();
  if (!worktree) return { ok: false, reason: 'no worktree recorded for this MR' };
  try {
    await fs.access(worktree);
  } catch {
    return { ok: false, reason: `worktree is gone: ${worktree}` };
  }
  const branch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], worktree);
  if (branch !== entry.branch) {
    return { ok: false, reason: `worktree is on '${branch}', expected '${entry.branch}'` };
  }
  if (await runGit(['status', '--porcelain'], worktree)) {
    return { ok: false, reason: 'worktree has uncommitted changes' };
  }
  await runGit(['fetch', config.remote, entry.branch], worktree);
  const remoteRef = `${config.remote}/${entry.branch}`;
  const behind = Number(await runGit(['rev-list', '--count', `HEAD..${remoteRef}`], worktree));
  const ahead = Number(await runGit(['rev-list', '--count', `${remoteRef}..HEAD`], worktree));
  if (behind > 0 && ahead > 0) {
    return { ok: false, reason: `local branch and ${remoteRef} have diverged` };
  }
  if (behind > 0) await runGit(['merge', '--ff-only', remoteRef], worktree);
  return { ok: true, worktree };
}

export function fixAgentPrompt(vars) {
  return FIX_AGENT_PROMPT.replace(/\$(MR_WATCH_[A-Z_]+)/g, (match, key) => (key in vars ? String(vars[key]) : match));
}

async function runFixAgent(config, entry, threads) {
  const worktree = entry.worktreePath;
  const iid = entry.iid;
  const dir = path.join(worktree, MR_WATCH_DIR);
  await fs.mkdir(dir, { recursive: true });
  const threadsFile = path.join(MR_WATCH_DIR, `${iid}.threads.json`);
  const resultFile = path.join(MR_WATCH_DIR, `${iid}.result.json`);
  await writeJsonFile(path.join(worktree, threadsFile), {
    mrIid: iid,
    mrUrl: entry.url || '',
    branch: entry.branch,
    targetBranch: entry.targetBranch,
    threads: threads.map(threadForAgent),
  });
  await fs.unlink(path.join(worktree, resultFile)).catch(() => {});

  const command = config.agentCommand;
  let claudeBin = '';
  if (command.includes('$MR_WATCH_CLAUDE_BIN')) {
    claudeBin = await resolveClaudeBinary(config.claudeBin);
    if (!claudeBin) {
      fail('Claude Code binary not found. Install the Claude Code CLI or set GITLAB_REVIEW_CLAUDE_BIN.');
    }
  }
  const vars = {
    MR_WATCH_THREADS_FILE: threadsFile,
    MR_WATCH_RESULT_FILE: resultFile,
    MR_WATCH_MR_IID: String(iid),
    MR_WATCH_BRANCH: entry.branch,
  };
  const env = {
    ...process.env,
    ...vars,
    MR_WATCH_PROMPT: fixAgentPrompt(vars),
    ...(claudeBin ? { MR_WATCH_CLAUDE_BIN: claudeBin } : {}),
  };
  if (config.agent === 'cursor') delete env.CURSOR_API_KEY;

  const logPath = path.join(config.rootWorkspace, MR_WATCH_DIR, `${iid}.agent.log`);
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  const logFile = await fs.open(logPath, 'a');
  await logFile.write(`\n--- ${new Date().toISOString()} fixing ${threads.length} thread(s) ---\n`);
  print(`MR !${iid}: ${config.agent} is fixing ${threads.length} thread(s). Log: ${path.relative(config.rootWorkspace, logPath)}`, colors.cyan);

  const exitCode = await new Promise((resolve) => {
    const child = spawn('bash', ['-lc', command], {
      cwd: worktree,
      env,
      stdio: ['ignore', logFile.fd, logFile.fd],
    });
    const timer = setTimeout(() => {
      print(`MR !${iid}: agent timed out after ${config.agentTimeoutMinutes} min; stopping it.`, colors.yellow);
      child.kill('SIGTERM');
    }, config.agentTimeoutMinutes * 60_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code == null ? 1 : code);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(1);
    });
  });
  await logFile.close();

  const result = await readJsonFileSafe(path.join(worktree, resultFile), null);
  const byId = new Map();
  for (const item of Array.isArray(result?.threads) ? result.threads : []) {
    if (item?.id) byId.set(String(item.id), item);
  }
  return { exitCode, byId };
}

async function syncPorts(config, entry, mr, worktree) {
  const targets = (Array.isArray(entry.portTargets) ? entry.portTargets : []).filter(Boolean);
  if (targets.length === 0) return;
  const mrReviewers = (mr?.reviewers || []).map((user) => Number(user?.id)).filter((id) => id > 0);
  try {
    const result = await runPort({
      workspace: worktree,
      rootWorkspace: config.rootWorkspace,
      sourceBranch: entry.branch,
      remote: config.remote,
      baseBranch: entry.baseBranch || entry.targetBranch,
      targets,
      reviewerIds: mrReviewers.length > 0 ? mrReviewers : config.reviewerIds,
      setStatus: '',
      pageId: entry.pageId || '',
      statusPropertyName: config.statusPropertyName,
      acceptPortAsIs: false,
      mrTitle: String(mr?.title || entry.title || ''),
      mrDescription: String(mr?.description || ''),
      gitlabToken: config.gitlabToken,
      gitlabProjectId: config.projectRef,
      gitlabApiUrl: config.gitlabApiUrl,
      notionToken: config.notionToken,
      notionApiUrl: config.notionApiUrl,
      notionApiVersion: config.notionApiVersion,
      dryRun: false,
    });
    if (config.watchPortMrs) {
      await registerPortMrs(config.rootWorkspace, result.ports, {
        pageId: entry.pageId,
        title: String(mr?.title || entry.title || ''),
      });
    }
    for (const port of result.ports) {
      if (port.skippedBecauseAlreadyOnTarget) continue;
      print(`MR !${entry.iid}: fix ported to ${port.portBranch} (${port.mrUrl || 'MR URL missing'}).`, colors.green);
    }
  } catch (error) {
    print(
      `MR !${entry.iid}: fix pushed, but porting it to ${targets.join(', ')} failed; port it by hand ` +
        `(notion-auto port in ${worktree}): ${error?.message || error}`,
      colors.yellow,
    );
  }
}

async function handleReviewThreads(config, entry, pending, projectRef, mr) {
  if (entry.fixRounds >= config.maxFixRounds) {
    if (!entry.fixRoundsExhaustedNotified) {
      print(
        `MR !${entry.iid}: ${pending.length} open thread(s) but the ${config.maxFixRounds} automatic fix rounds are used up. Needs a person.`,
        colors.yellow,
      );
      entry.fixRoundsExhaustedNotified = true;
    }
    return;
  }
  const prepared = await prepareWorktree(entry, config);
  if (!prepared.ok) {
    // Port MRs have no worktree, so their threads always need a person; say so once.
    if (entry.lastPrepareFailure !== prepared.reason) {
      print(`MR !${entry.iid}: cannot fix threads automatically (${prepared.reason}); needs a person.`, colors.yellow);
    }
    entry.lastPrepareFailure = prepared.reason;
    return;
  }
  delete entry.lastPrepareFailure;
  if (config.dryRun) {
    print(`[dry-run] MR !${entry.iid}: would dispatch ${config.agent} for ${pending.length} thread(s).`, colors.yellow);
    return;
  }

  const headBefore = await runGit(['rev-parse', 'HEAD'], prepared.worktree);
  entry.fixRounds = Number(entry.fixRounds || 0) + 1;
  const { exitCode, byId } = await runFixAgent(config, entry, pending);

  if (await runGit(['status', '--porcelain'], prepared.worktree)) {
    await runGit(['add', '-A'], prepared.worktree);
    await runGit(['commit', '-m', `fix: address review feedback on !${entry.iid}`], prepared.worktree);
  }
  const headAfter = await runGit(['rev-parse', 'HEAD'], prepared.worktree);
  const pushed = headAfter !== headBefore;
  if (pushed) {
    await runGit(['push', config.remote, `HEAD:${entry.branch}`], prepared.worktree);
    entry.lastFixPushedAt = new Date().toISOString();
    entry.lastFixSha = headAfter;
    print(`MR !${entry.iid}: pushed ${shortSha(headAfter)}.`, colors.green);
    await syncPorts(config, entry, mr, prepared.worktree);
  }

  if (byId.size === 0) {
    print(
      `MR !${entry.iid}: agent exited with code ${exitCode} and left no result; will retry next pass.`,
      colors.yellow,
    );
    return;
  }

  for (const thread of pending) {
    const outcome = byId.get(thread.id);
    if (!outcome) continue;
    const fixed = normalize(outcome.status) === 'fixed' && pushed;
    const reply = String(outcome.reply || '').trim() || (fixed ? 'Addressed.' : 'Left as is; needs a person to look.');
    const body = fixed ? `${reply}\n\nFixed in ${shortSha(headAfter)}.` : reply;
    try {
      await gitlabRequest(
        config,
        `/projects/${projectRef}/merge_requests/${entry.iid}/discussions/${thread.id}/notes`,
        { method: 'POST', body: { body } },
      );
      if (fixed && config.resolveFixed) {
        await gitlabRequest(
          config,
          `/projects/${projectRef}/merge_requests/${entry.iid}/discussions/${thread.id}?resolved=true`,
          { method: 'PUT' },
        );
      }
      entry.handledNotes[thread.id] = String(thread.last?.id || '');
      print(`MR !${entry.iid}: thread ${thread.id.slice(0, 8)} ${fixed ? 'fixed and resolved' : 'answered, left open'}.`, colors.dim);
    } catch (error) {
      print(`MR !${entry.iid}: reply on thread ${thread.id.slice(0, 8)} failed: ${error?.message || error}`, colors.yellow);
    }
  }
}

function markMerged(entry, mr) {
  entry.phase = entry.notifyDeploy === false ? 'done' : 'deploy';
  entry.mergedAt = String(mr.merged_at || new Date().toISOString());
  entry.mergeSha = String(mr.merge_commit_sha || mr.squash_commit_sha || mr.sha || '');
}

function mergedMessage(entry) {
  return entry.notifyDeploy === false
    ? `no longer watched (port MR; the ticket status follows the main MR's deploy).`
    : `watching the ${entry.targetBranch} deploy.`;
}

async function reviewPass(config, entry, projectRef, meId) {
  const mr = await gitlabRequest(config, `/projects/${projectRef}/merge_requests/${entry.iid}`);
  entry.url = String(mr.web_url || entry.url || '');
  entry.title = String(mr.title || entry.title || '');
  if (mr.state === 'merged') {
    markMerged(entry, mr);
    print(`MR !${entry.iid}: merged; ${mergedMessage(entry)}`, colors.green);
    return;
  }
  if (mr.state === 'closed') {
    entry.phase = 'closed';
    print(`MR !${entry.iid}: closed; no longer watched.`, colors.dim);
    return;
  }

  const discussions = await gitlabRequestAll(
    config,
    `/projects/${projectRef}/merge_requests/${entry.iid}/discussions`,
  );
  const threads = discussions.map(summarizeThread).filter(Boolean);
  const open = threads.filter((thread) => !thread.resolved);
  const pending = open.filter(
    (thread) =>
      Number(thread.last?.author?.id) !== meId &&
      entry.handledNotes[thread.id] !== String(thread.last?.id || ''),
  );

  if (pending.length > 0) {
    await handleReviewThreads(config, entry, pending, projectRef, mr);
    return;
  }
  if (open.length > 0) {
    print(`MR !${entry.iid}: ${open.length} thread(s) still open, waiting on reviewers.`, colors.dim);
    return;
  }

  const approvals = await gitlabRequest(
    config,
    `/projects/${projectRef}/merge_requests/${entry.iid}/approvals`,
  );
  const approvers = (approvals?.approved_by || [])
    .map((item) => item?.user)
    .filter((user) => user && Number(user.id) !== meId);
  if (approvers.length === 0) {
    print(`MR !${entry.iid}: no open threads; waiting for an approval.`, colors.dim);
    return;
  }
  if (entry.lastFixPushedAt && latestApprovalAt(discussions, meId) < entry.lastFixPushedAt) {
    print(`MR !${entry.iid}: approval predates the last automatic fix; waiting for a fresh approval.`, colors.dim);
    return;
  }
  if (mr.draft) {
    print(`MR !${entry.iid}: still a draft.`, colors.dim);
    return;
  }
  const pipelineStatus = String(mr.head_pipeline?.status || '');
  if (pipelineStatus && pipelineStatus !== 'success') {
    print(`MR !${entry.iid}: approved, pipeline is ${pipelineStatus}.`, pipelineStatus === 'failed' ? colors.yellow : colors.dim);
    return;
  }
  if (mr.detailed_merge_status !== 'mergeable') {
    print(`MR !${entry.iid}: approved, GitLab merge status is ${mr.detailed_merge_status}.`, colors.yellow);
    return;
  }
  if (!config.autoMerge) {
    print(`MR !${entry.iid}: ready to merge (GITLAB_MR_WATCH_AUTO_MERGE=false).`, colors.green);
    await askForMerge(config, entry, mr);
    return;
  }
  if (config.dryRun) {
    print(`[dry-run] MR !${entry.iid}: would merge into ${mr.target_branch}.`, colors.yellow);
    return;
  }
  const merged = await gitlabRequest(config, `/projects/${projectRef}/merge_requests/${entry.iid}/merge`, {
    method: 'PUT',
    body: { sha: mr.sha, should_remove_source_branch: false },
  });
  markMerged(entry, merged);
  print(
    `MR !${entry.iid}: merged into ${mr.target_branch} (approved by ${approvers.map((user) => user.username).join(', ')}); ${mergedMessage(entry)}`,
    colors.green,
  );
}

async function slackRequest(config, method, params = {}, { post = false } = {}) {
  const url = `${config.slackApiUrl}/${method}`;
  const init = post
    ? {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.slackToken}`, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(params),
      }
    : { headers: { Authorization: `Bearer ${config.slackToken}` } };
  const query = new URLSearchParams();
  if (!post) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== '' && value != null) query.set(key, String(value));
    }
  }
  const response = await fetch(post ? url : `${url}?${query}`, init);
  if (response.status === 429) {
    fail(`Slack rate-limited ${method}; retry after ${response.headers.get('retry-after') || '?'}s.`);
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || !payload?.ok) {
    const needed = payload?.needed ? ` (token needs the ${payload.needed} scope)` : '';
    fail(`Slack ${method} failed: ${payload?.error || `HTTP ${response.status}`}${needed}`);
  }
  return payload;
}

function slackMessageText(message) {
  return [
    message?.text || '',
    JSON.stringify(message?.attachments || []),
    JSON.stringify(message?.blocks || []),
  ].join('\n');
}

// True when the message links this MR: its web URL not followed by another digit, so !39 never
// matches !391. Slack escapes "/" as "\/" inside the JSON of blocks and attachments.
export function messageLinksMr(message, webUrl) {
  if (!webUrl) return false;
  const raw = slackMessageText(message).replace(/\\\//g, '/');
  const escaped = webUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}(?!\\d)`).test(raw);
}

// The notifier's top-level message for this MR in SLACK_REVIEW_CHANNEL_ID; the newest one wins
// when the MR was announced more than once.
async function findMrNotifierMessage(config, mr) {
  const created = Date.parse(mr.created_at || '') || Date.now() - 30 * 86_400_000;
  const oldest = ((created - 60_000) / 1000).toFixed(6);
  let cursor = '';
  let found = null;
  for (let page = 0; page < 10; page += 1) {
    const payload = await slackRequest(config, 'conversations.history', {
      channel: config.slackChannelId,
      oldest,
      limit: 200,
      cursor,
    });
    for (const message of payload.messages || []) {
      if (message.thread_ts && message.thread_ts !== message.ts) continue;
      if (!messageLinksMr(message, mr.web_url)) continue;
      if (!found || Number(message.ts) > Number(found.ts)) found = message;
    }
    cursor = String(payload.response_metadata?.next_cursor || '');
    if (!cursor) break;
  }
  return found;
}

export function buildMergeRequestText(config, entry) {
  return `<@${config.mergeRequestUserId}> MR !${entry.iid} ${config.mergeRequestText}`;
}

// Approved, green, mergeable, and merging is off: ask the person who merges
// (SLACK_MERGE_REQUEST_USER_ID) once per head commit, in the notifier's thread for the MR.
async function askForMerge(config, entry, mr) {
  if (!config.mergeRequestUserId) return;
  if (entry.mergeRequestedSha && entry.mergeRequestedSha === mr.sha) return;
  if (!config.slackToken || !config.slackChannelId) {
    print(`MR !${entry.iid}: SLACK_TOKEN and SLACK_REVIEW_CHANNEL_ID are needed to ask for the merge on Slack.`, colors.yellow);
    return;
  }
  try {
    const parent = await findMrNotifierMessage(config, mr);
    if (!parent) {
      print(`MR !${entry.iid}: no notifier message for it in ${config.slackChannelId}; merge request not posted, retrying next pass.`, colors.yellow);
      return;
    }
    // No record yet (first ask, or a lost state file): skip when the thread already tags them.
    // After a new push the record holds the old commit, so the re-approved MR is asked for again.
    const replies = entry.mergeRequestedSha
      ? { messages: [] }
      : await slackRequest(config, 'conversations.replies', { channel: config.slackChannelId, ts: parent.ts, limit: 200 });
    const already = (replies.messages || []).some(
      (message) =>
        message.ts !== parent.ts &&
        String(message.text || '').includes(`<@${config.mergeRequestUserId}>`) &&
        /\bapproved\b/i.test(String(message.text || '')),
    );
    if (already) {
      entry.mergeRequestedSha = mr.sha;
      print(`MR !${entry.iid}: merge already asked for in its Slack thread.`, colors.dim);
      return;
    }
    const text = buildMergeRequestText(config, entry);
    if (config.dryRun) {
      print(`[dry-run] MR !${entry.iid}: would reply in thread ${parent.ts}: ${text}`, colors.yellow);
      return;
    }
    await slackRequest(
      config,
      'chat.postMessage',
      { channel: config.slackChannelId, thread_ts: parent.ts, text, unfurl_links: false },
      { post: true },
    );
    entry.mergeRequestedSha = mr.sha;
    entry.mergeRequestedAt = new Date().toISOString();
    print(`MR !${entry.iid}: asked for the merge in its Slack thread.`, colors.green);
  } catch (error) {
    print(`MR !${entry.iid}: could not ask for the merge on Slack: ${error?.message || error}; retrying next pass.`, colors.yellow);
  }
}

async function findDeployPipeline(config, entry, projectRef) {
  const pipelines = await gitlabRequest(
    config,
    `/projects/${projectRef}/pipelines?ref=${encodeURIComponent(entry.targetBranch)}&updated_after=${encodeURIComponent(
      entry.mergedAt,
    )}&order_by=id&sort=desc&per_page=20`,
  );
  const activeStatuses = ['created', 'waiting_for_resource', 'preparing', 'pending', 'running'];
  let inProgress = false;
  let finishedWithoutJob = 0;
  for (const pipeline of Array.isArray(pipelines) ? pipelines : []) {
    // A newer merge often cancels the rest of a pipeline after its deploy job already
    // succeeded, so the deploy job decides, not the pipeline status.
    if (config.deployJobName) {
      const jobs = await gitlabRequestAll(config, `/projects/${projectRef}/pipelines/${pipeline.id}/jobs`);
      const deployJob = jobs.find((job) => job.name === config.deployJobName);
      if (!deployJob && !activeStatuses.includes(pipeline.status)) finishedWithoutJob += 1;
      if (activeStatuses.includes(deployJob?.status)) inProgress = true;
      if (deployJob?.status !== 'success') continue;
    } else {
      if (activeStatuses.includes(pipeline.status)) inProgress = true;
      if (pipeline.status !== 'success') continue;
    }
    const base = await gitlabRequest(
      config,
      `/projects/${projectRef}/repository/merge_base?refs[]=${entry.mergeSha}&refs[]=${pipeline.sha}`,
    );
    if (String(base?.id || '') !== entry.mergeSha) continue;
    return { pipeline, inProgress };
  }
  const checked = Array.isArray(pipelines) ? pipelines.length : 0;
  return { pipeline: null, inProgress, missingJob: checked > 0 && finishedWithoutJob === checked };
}

// Read by done/push/--add: test steps for QA, written by the agent into a Markdown file.
export async function readQaInstructions(filePath, baseDir = process.cwd()) {
  const file = String(filePath || '').trim();
  if (!file) return '';
  const resolved = path.resolve(baseDir, file);
  let text = '';
  try {
    text = await fs.readFile(resolved, 'utf8');
  } catch {
    fail(`Could not read --qa-file: ${resolved}`);
  }
  const trimmed = text.trim();
  if (!trimmed) fail(`--qa-file is empty: ${resolved}`);
  return trimmed;
}

// Notion comments are plain rich text, so drop Markdown syntax that would show up literally.
export function plainQaText(markdown) {
  return String(markdown || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^(\s*)[-*]\s+\[[ xX]\]\s+/, '$1- ')
        .replace(/^(\s*)\*\s+/, '$1- ')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__(.+?)__/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1 ($2)')
        .trimEnd(),
    )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sectionUnderHeading(lines, pattern) {
  let level = 0;
  const picked = [];
  for (const line of lines) {
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/) || line.match(/^\s*\*\*([^*]+)\*\*:?\s*$/);
    if (heading) {
      const isHash = heading[0].trimStart().startsWith('#');
      const headingLevel = isHash ? heading[1].length : 6;
      const text = (isHash ? heading[2] : heading[1]).trim();
      if (level) {
        if (headingLevel <= level) break;
      } else if (pattern.test(text)) {
        level = headingLevel;
        continue;
      }
    }
    if (level) picked.push(line);
  }
  return picked.join('\n').trim();
}

export function qaFromMrDescription(description) {
  const lines = String(description || '').replace(/\r\n/g, '\n').split('\n');
  return sectionUnderHeading(lines, QA_STEPS_HEADING_PATTERN) || sectionUnderHeading(lines, QA_FALLBACK_HEADING_PATTERN);
}

async function qaFromWorktree(config, entry) {
  let worktree = String(entry.worktreePath || '').trim();
  if (!(await pathExists(worktree)) && entry.branch) {
    worktree = await findWorktreeForBranch(config.rootWorkspace, entry.branch);
  }
  if (!worktree) return '';
  try {
    return (await fs.readFile(path.join(worktree, WORKTREE_QA_FILE), 'utf8')).trim();
  } catch {
    return '';
  }
}

function textChunks(content, annotations = null) {
  const parts = [];
  for (let i = 0; i < content.length; i += NOTION_TEXT_CHUNK) {
    parts.push({
      type: 'text',
      text: { content: content.slice(i, i + NOTION_TEXT_CHUNK) },
      ...(annotations ? { annotations } : {}),
    });
  }
  return parts;
}

async function resolveQaSteps(config, entry, projectRef) {
  if (entry.qaInstructions) return { text: plainQaText(entry.qaInstructions), source: 'qa-file' };
  const fromWorktree = await qaFromWorktree(config, entry);
  if (fromWorktree) return { text: plainQaText(fromWorktree), source: 'worktree-qa-file' };
  try {
    const mr = await gitlabRequest(config, `/projects/${projectRef}/merge_requests/${entry.iid}`);
    const fromMr = qaFromMrDescription(mr?.description);
    if (fromMr) return { text: plainQaText(fromMr), source: 'mr-description' };
  } catch {
    // fall through to the generic pointer
  }
  return { text: '', source: 'none' };
}

export function buildDeployedCommentRichText(config, entry, qaSteps) {
  const richText = [];
  for (const userId of config.mentionIds) {
    richText.push({ type: 'mention', mention: { user: { id: userId } } });
    richText.push({ type: 'text', text: { content: ' ' } });
  }
  richText.push({ type: 'text', text: { content: `${config.deployedComment}: ` } });
  richText.push({
    type: 'text',
    text: { content: entry.title || `MR !${entry.iid}`, link: entry.url ? { url: entry.url } : null },
  });
  richText.push({ type: 'text', text: { content: '\n\n' } });
  richText.push(...textChunks(`How to test on ${entry.targetBranch || 'acceptance'}`, { bold: true }));
  richText.push({ type: 'text', text: { content: '\n' } });
  richText.push(
    ...textChunks(
      qaSteps ||
        'No test steps were recorded for this change. Use the problem described in this ticket: repeat it on acceptance and check that it no longer happens.',
    ),
  );
  richText.push({ type: 'text', text: { content: '\n\n' } });
  richText.push(...textChunks('How to confirm', { bold: true }));
  richText.push({ type: 'text', text: { content: '\n' } });
  richText.push(...textChunks(config.qaConfirmText || DEFAULT_QA_CONFIRM_TEXT));
  return richText.slice(0, 100);
}

// Posts the "Live on acceptance" comment. With NOTION_COMMENT_VIA=mcp (default) it goes through
// Claude Code and the Notion MCP, so it is posted as the developer (the way the team comments every
// day) and mentions work without giving the integration "Read user information". The exact rich
// text built here is passed through unchanged. If that fails, the integration token is the fallback.
// Before every attempt the ticket's comments are checked, so an attempt that posted but reported an
// error is never posted twice.
async function postDeployedComment(config, entry, projectRef) {
  const qa = await resolveQaSteps(config, entry, projectRef);
  entry.qaSource = qa.source;
  const richText = buildDeployedCommentRichText(config, entry, qa.text);
  if (await deployedCommentExists(config, entry)) {
    print(`MR !${entry.iid}: the deploy comment is already on the ticket; not posting it again.`, colors.dim);
    return;
  }
  if (config.commentVia === 'mcp' || !config.notionToken) {
    const viaMcp = await postCommentViaMcp(config, entry, richText);
    if (viaMcp.ok || (await deployedCommentExists(config, entry))) {
      entry.commentVia = 'mcp';
      return;
    }
    if (!config.notionToken) {
      fail(`posting the deploy comment through the Notion MCP failed (${viaMcp.reason}); the next deploy pass retries.`);
    }
    print(`MR !${entry.iid}: posting through the Notion MCP failed (${viaMcp.reason}); trying the integration token.`, colors.yellow);
  }
  await notionRequest(config, '/comments', {
    method: 'POST',
    body: { parent: { page_id: entry.pageId }, rich_text: richText },
  });
  entry.commentVia = 'api';
}

function richTextPlain(items) {
  return (Array.isArray(items) ? items : [])
    .map((item) => String(item?.plain_text ?? item?.text?.content ?? ''))
    .join('');
}

async function deployedCommentExists(config, entry) {
  const title = String(entry.title || `MR !${entry.iid}`);
  const lead = `${config.deployedComment}: ${title}`;
  if (!config.notionToken) {
    // Unreadable comments count as absent: better a rare duplicate than no QA hand-off.
    return (await deployedCommentExistsViaMcp(config, entry, lead)) === true;
  }
  try {
    let cursor = '';
    for (let page = 0; page < 10; page += 1) {
      const query = `block_id=${encodeURIComponent(entry.pageId)}&page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`;
      const result = await notionRequest(config, `/comments?${query}`);
      for (const comment of result.results || []) {
        if (richTextPlain(comment.rich_text).includes(lead)) return true;
      }
      if (!result.has_more || !result.next_cursor) break;
      cursor = encodeURIComponent(result.next_cursor);
    }
  } catch {
    // Cannot read comments: fall through and post; better a rare duplicate than no QA hand-off.
  }
  return false;
}

// One Notion task done through Claude Code (`claude -p`) and the Notion MCP, as the developer.
// There is no integration token, so this is how mr-watch reads and writes tickets. The task's input
// goes in a JSON file the agent reads; it answers with one tagged line that the caller parses.
async function runNotionMcpTask(config, entry, { kind, payload, tools, instructions }) {
  const claudeBin = await resolveClaudeBinary(config.claudeBin);
  if (!claudeBin) return { ok: false, result: '', reason: 'Claude Code binary not found' };
  const dir = path.join(config.rootWorkspace, MR_WATCH_DIR);
  await fs.mkdir(dir, { recursive: true });
  const payloadFile = path.join(dir, `${entry.iid}.${kind}.json`);
  await writeJsonFile(payloadFile, payload);
  const prompt =
    `Read ${payloadFile}. ${instructions} ` +
    `Do not call any tool except Read and ${tools.join(', ')}. Do not change anything else in Notion.`;
  // Spawned without a shell: the prompt is an argument, never parsed by bash.
  const args = ['-p', prompt, '--output-format', 'json', '--max-turns', '6', '--allowedTools', 'Read', ...tools];
  // These tasks are mechanical (copy a payload into one tool call, read one value), so a small
  // model does them; NOTION_MCP_MODEL=inherit uses the Claude Code default model instead.
  if (config.notionMcpModel && config.notionMcpModel !== 'inherit') args.push('--model', config.notionMcpModel);
  const logPath = path.join(dir, `${entry.iid}.notion.log`);
  const output = await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(claudeBin, args, { cwd: config.rootWorkspace, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGTERM'), config.commentTimeoutMinutes * 60_000);
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: String(error?.message || error) });
    });
  });
  await fs.appendFile(
    logPath,
    `\n--- ${new Date().toISOString()} ${kind} exit ${output.code} ---\n${output.stdout}\n${output.stderr}\n`,
  ).catch(() => {});
  let result = '';
  let isError = output.code !== 0;
  try {
    const parsed = JSON.parse(output.stdout);
    result = String(parsed.result || '');
    isError = isError || Boolean(parsed.is_error);
  } catch {
    result = output.stdout;
  }
  const reason = `${(result || output.stderr || `exit ${output.code}`).replace(/\s+/g, ' ').trim().slice(0, 300)}; log: ${path.relative(
    config.rootWorkspace,
    logPath,
  )}`;
  return { ok: !isError, result, reason };
}

export async function postCommentViaMcp(config, entry, richText) {
  const tool = config.mcpCommentTool;
  const run = await runNotionMcpTask(config, entry, {
    kind: 'comment',
    payload: { page_id: entry.pageId, rich_text: richText },
    tools: [tool],
    instructions:
      'Post one comment on a Notion page: the file holds "page_id" and "rich_text". ' +
      `Call ${tool} exactly once with that page_id and that rich_text array, unchanged: do not rewrite, ` +
      'reorder, shorten, or add anything, and do not use the markdown parameter. ' +
      'If the call succeeds, answer with the single word POSTED. If it fails, answer FAILED: followed by the error.',
  });
  if (run.ok && /^\s*POSTED\b/.test(run.result)) return { ok: true };
  return { ok: false, reason: run.reason };
}

// The answer line of a status read: "STATUS: <value>", "(none)" for an empty property.
export function parseMcpStatusAnswer(result) {
  const match = String(result || '').match(/^\s*STATUS:[ \t]*(.*)$/m);
  if (!match) return null;
  const value = match[1].trim().replace(/^["'`]|["'`]$/g, '').trim();
  return /^\(?none\)?$/i.test(value) ? '' : value;
}

export async function readStatusViaMcp(config, entry) {
  const tool = config.mcpFetchTool;
  const run = await runNotionMcpTask(config, entry, {
    kind: 'status-read',
    payload: { page_id: entry.pageId, property: config.statusPropertyName },
    tools: [tool],
    instructions:
      'The file holds "page_id" and "property". ' +
      `Call ${tool} once with id set to that page_id. Among the page properties, find the one named exactly "property". ` +
      'Answer with a single line: STATUS: followed by its value exactly as shown, or STATUS: (none) when it has no value. ' +
      'If the page has no such property, answer FAILED: property not found. If the call fails, answer FAILED: followed by the error.',
  });
  const status = run.ok ? parseMcpStatusAnswer(run.result) : null;
  if (status === null) fail(`Could not read the ticket status through the Notion MCP (${run.reason}).`);
  return status;
}

async function setStatusViaMcp(config, entry, targetStatus) {
  const tool = config.mcpUpdatePageTool;
  const run = await runNotionMcpTask(config, entry, {
    kind: 'status-set',
    payload: {
      page_id: entry.pageId,
      command: 'update_properties',
      properties: { [config.statusPropertyName]: targetStatus },
      allow_async: false,
    },
    tools: [tool],
    instructions:
      `Call ${tool} exactly once with the arguments in that file (page_id, command, properties, allow_async), unchanged. ` +
      'If the call succeeds, answer with the single word UPDATED. If it fails, answer FAILED: followed by the error.',
  });
  if (!(run.ok && /^\s*UPDATED\b/.test(run.result))) {
    fail(`Could not set the ticket status through the Notion MCP (${run.reason}).`);
  }
}

// true / false, or null when the comments could not be read.
export async function deployedCommentExistsViaMcp(config, entry, lead) {
  const tool = config.mcpGetCommentsTool;
  const run = await runNotionMcpTask(config, entry, {
    kind: 'comment-check',
    payload: { page_id: entry.pageId, text: lead },
    tools: [tool],
    instructions:
      'The file holds "page_id" and "text". ' +
      `Call ${tool} with that page_id and include_resolved true. If some discussions were left out ` +
      '(shown-count below total-count), fetch the omitted ones by discussion_id too. ' +
      'If any comment contains "text" (ignore mentions, links and formatting), answer with the single word FOUND; ' +
      'otherwise answer NOT_FOUND. If a call fails, answer FAILED: followed by the error.',
  });
  if (!run.ok) return null;
  if (/^\s*NOT_FOUND\b/.test(run.result)) return false;
  if (/^\s*FOUND\b/.test(run.result)) return true;
  return null;
}

export const DEFAULT_STATUS_ORDER = [
  'Triage',
  'Scope',
  'Backlog',
  'Ready for dev',
  'On hold / Blocked',
  'In progress',
  'Done(Not released)',
  'Released',
];

function statusRank(status, order) {
  const needle = normalize(status);
  if (!needle) return -1;
  return order.findIndex((item) => normalize(item) === needle);
}

export function canAdvanceStatus(currentStatus, targetStatus, order = DEFAULT_STATUS_ORDER) {
  const targetRank = statusRank(targetStatus, order);
  if (targetRank < 0) return { allowed: false, reason: `target status '${targetStatus}' is not in the status order` };
  if (!String(currentStatus || '').trim()) return { allowed: true, reason: 'ticket has no status' };
  const currentRank = statusRank(currentStatus, order);
  if (currentRank < 0) return { allowed: false, reason: `current status '${currentStatus}' is not in the status order` };
  if (currentRank >= targetRank) return { allowed: false, reason: 'ticket is already at or past the deployed status' };
  return { allowed: true, reason: 'advance' };
}

async function readNotionStatus(config, entry) {
  if (!config.notionToken) return readStatusViaMcp(config, entry);
  const page = await notionRequest(config, `/pages/${encodeURIComponent(entry.pageId)}`);
  const match = Object.entries(page?.properties || {}).find(
    ([name]) => normalize(name) === normalize(config.statusPropertyName),
  );
  if (!match) fail(`Status property "${config.statusPropertyName}" not found on the ticket.`);
  const property = match[1];
  return String((property.type === 'status' ? property.status?.name : property.select?.name) || '').trim();
}

// Only called once canAdvanceStatus allowed the move, so the ticket is not at targetStatus yet.
async function setNotionStatus(config, entry, targetStatus) {
  if (!config.notionToken) {
    await setStatusViaMcp(config, entry, targetStatus);
    return true;
  }
  const pageId = entry.pageId;
  const page = await notionRequest(config, `/pages/${encodeURIComponent(pageId)}`);
  const match = Object.entries(page?.properties || {}).find(
    ([name]) => normalize(name) === normalize(config.statusPropertyName),
  );
  if (!match) fail(`Status property "${config.statusPropertyName}" not found on the ticket.`);
  const [name, property] = match;
  const current = property.type === 'status' ? property.status?.name : property.select?.name;
  if (normalize(current) === normalize(targetStatus)) return false;
  const payload =
    property.type === 'status'
      ? { status: { name: targetStatus } }
      : property.type === 'select'
        ? { select: { name: targetStatus } }
        : fail(`Property "${name}" has unsupported type "${property.type}".`);
  await notionRequest(config, `/pages/${encodeURIComponent(pageId)}`, {
    method: 'PATCH',
    body: { properties: { [name]: payload } },
  });
  return true;
}

async function deployPass(config, entry, projectRef) {
  // Only the MR into the configured target branch (acceptance) reports a deploy. Port MRs and
  // entries registered before ports were tagged (e.g. old `-dev` MRs) just stop being watched.
  if (entry.notifyDeploy === false || (entry.targetBranch && entry.targetBranch !== config.targetBranch)) {
    entry.phase = 'done';
    return;
  }
  // GitLab is checked first: Notion is only read once the deploy is out, since without a token
  // every Notion read is a Claude Code run.
  if (!entry.mergeSha || !entry.mergedAt) {
    const mr = await gitlabRequest(config, `/projects/${projectRef}/merge_requests/${entry.iid}`);
    markMerged(entry, mr);
  }
  const { pipeline, inProgress, missingJob } = await findDeployPipeline(config, entry, projectRef);
  if (!pipeline && missingJob) {
    print(
      `MR !${entry.iid}: no ${entry.targetBranch} pipeline since the merge has a job named '${config.deployJobName}'; ` +
        'check GITLAB_DEPLOY_JOB_NAME against the CI job that deploys.',
      colors.yellow,
    );
    return;
  }
  if (!pipeline) {
    print(
      `MR !${entry.iid}: not deployed to ${entry.targetBranch} yet${inProgress ? ' (pipeline running)' : ''}.`,
      colors.dim,
    );
    return;
  }
  if (!entry.pageId) {
    print(`MR !${entry.iid}: deployed in pipeline ${pipeline.id}, but no Notion ticket is linked.`, colors.yellow);
    entry.phase = 'done';
    return;
  }
  if (config.dryRun) {
    print(
      `[dry-run] MR !${entry.iid}: deployed in pipeline ${pipeline.id}; would read the ticket status, then comment and set ` +
        `'${config.deployedStatus}' unless the ticket is already there or past it.`,
      colors.yellow,
    );
    return;
  }
  // Never move a ticket backwards: if it already reached the deployed status or anything after
  // it (Released), or sits in a status outside the ladder (Cancelled, Duplicate), leave the
  // ticket alone, post nothing, and stop watching. Once the comment is up the ticket was
  // advanceable, so a retry after a failed status write skips the read.
  if (!entry.deployCommentAt) {
    const current = await readNotionStatus(config, entry);
    const check = canAdvanceStatus(current, config.deployedStatus, config.statusOrder);
    if (!check.allowed) {
      entry.phase = 'done';
      entry.deploySkippedReason = check.reason;
      print(`MR !${entry.iid}: ticket is '${current || '(empty)'}'; not touching it (${check.reason}).`, colors.dim);
      return;
    }
    await postDeployedComment(config, entry, projectRef);
    entry.deployCommentAt = new Date().toISOString();
  }
  const changed = await setNotionStatus(config, entry, config.deployedStatus);
  entry.phase = 'done';
  entry.deployedAt = new Date().toISOString();
  entry.deployPipelineId = pipeline.id;
  print(
    `MR !${entry.iid}: live on ${entry.targetBranch} (pipeline ${pipeline.id}); ticket commented and ${
      changed ? `set to '${config.deployedStatus}'` : `already '${config.deployedStatus}'`
    }.`,
    colors.green,
  );
  if (config.cleanupAfterDeploy) await runTicketCleanup(config, entry);
}

// What the bridge did when it saw the ticket reach the cleanup status: remove the intake files,
// the root handoff alias, and the ticket worktree when it is clean and pushed. Without a token the
// bridge cannot poll, so mr-watch runs it right after it sets the status itself.
async function runTicketCleanup(config, entry) {
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'notion-polling-bridge.js');
  const result = await runCommandCapture(
    'node',
    [script, '--workspace', config.rootWorkspace, '--cleanup-page-id', entry.pageId],
    { cwd: config.rootWorkspace },
  ).catch((error) => ({ code: 1, stdout: '', stderr: String(error?.message || error) }));
  for (const line of String(result.stdout || '').split('\n')) {
    const text = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (text) print(`MR !${entry.iid}: ${text}`, colors.dim);
  }
  if (result.code !== 0) {
    print(`MR !${entry.iid}: ticket cleanup failed: ${String(result.stderr || '').trim() || `exit ${result.code}`}`, colors.yellow);
  }
}

async function resolveConfig(args, workspace) {
  try {
    process.chdir(workspace);
  } catch {
    fail(`Workspace path is not accessible: ${workspace}`);
  }
  const rootWorkspace = await resolveRootWorkspace(process.cwd());
  const loaded = await loadLocalEnv(args, process.cwd(), rootWorkspace);
  const value = (key, fallback = '') => String(process.env[key] || loaded.values[key] || fallback).trim();
  const agent = normalize(getOptionalArg(args, 'agent', value('GITLAB_MR_WATCH_AGENT', value('GITLAB_REVIEW_AGENT', DEFAULT_AGENT))));
  if (!AGENTS.has(agent)) fail(`GITLAB_MR_WATCH_AGENT must be "cursor" or "claude" (got "${agent}").`);
  const remote = value('GITLAB_REMOTE', value('NOTION_AGENT_GIT_REMOTE', DEFAULT_GIT_REMOTE));
  let remoteUrl = '';
  try {
    remoteUrl = await runGit(['remote', 'get-url', remote], rootWorkspace);
  } catch {
    remoteUrl = '';
  }
  const targetBranch = value('GITLAB_TARGET_BRANCH', DEFAULT_TARGET_BRANCH);
  return {
    rootWorkspace,
    envSource: loaded.source,
    remote,
    targetBranch,
    gitlabToken: value('GITLAB_TOKEN'),
    gitlabApiUrl: value('GITLAB_API_URL', inferGitlabApiUrl(remoteUrl)),
    projectRef: value('GITLAB_PROJECT_ID') || encodeURIComponent(parseGitlabProjectPath(remoteUrl) || ''),
    notionToken: value('NOTION_API_TOKEN'),
    notionApiUrl: value('NOTION_API_URL', DEFAULT_NOTION_API_URL).replace(/\/$/, ''),
    notionApiVersion: value('NOTION_API_VERSION', DEFAULT_NOTION_API_VERSION),
    statusPropertyName: value('NOTION_STATUS_PROPERTY', 'Status'),
    deployedStatus: value('NOTION_DEPLOYED_STATUS', DEFAULT_DEPLOYED_STATUS),
    statusOrder: value('NOTION_STATUS_ORDER', value('GITLAB_MERGE_SYNC_STATUS_ORDER'))
      ? value('NOTION_STATUS_ORDER', value('GITLAB_MERGE_SYNC_STATUS_ORDER')).split('|').map((item) => item.trim()).filter(Boolean)
      : DEFAULT_STATUS_ORDER,
    deployedComment: value('NOTION_DEPLOYED_COMMENT', DEFAULT_DEPLOYED_COMMENT),
    qaConfirmText: value('NOTION_QA_CONFIRM_TEXT', DEFAULT_QA_CONFIRM_TEXT),
    mentionIds: parseList(value('NOTION_DEPLOYED_MENTION_IDS')),
    deployJobName: value('GITLAB_DEPLOY_JOB_NAME', `deploy-${targetBranch}`),
    reviewerIds: parseList(value('GITLAB_REVIEWER_IDS')).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0),
    agent,
    agentCommand: value(
      'GITLAB_MR_WATCH_AGENT_COMMAND',
      agent === 'claude' ? DEFAULT_CLAUDE_FIX_COMMAND : DEFAULT_CURSOR_FIX_COMMAND,
    ),
    claudeBin: value('GITLAB_REVIEW_CLAUDE_BIN'),
    maxFixRounds: parseInteger(value('GITLAB_MR_WATCH_MAX_FIX_ROUNDS'), DEFAULT_MAX_FIX_ROUNDS),
    agentTimeoutMinutes: parseInteger(value('GITLAB_MR_WATCH_AGENT_TIMEOUT_MINUTES'), DEFAULT_AGENT_TIMEOUT_MINUTES),
    resolveFixed: parseBoolean(value('GITLAB_MR_WATCH_RESOLVE_FIXED'), true),
    autoMerge: parseBoolean(value('GITLAB_MR_WATCH_AUTO_MERGE'), true),
    discover: parseBoolean(value('GITLAB_MR_WATCH_DISCOVER'), true),
    // Port MRs into dev still get the review fixes, but are only followed (merged, merge asked
    // for on Slack) when this is true.
    watchPortMrs: parseBoolean(value('GITLAB_MR_WATCH_PORT_MRS'), false),
    slackToken: value('SLACK_TOKEN'),
    slackApiUrl: value('SLACK_API_URL', DEFAULT_SLACK_API_URL).replace(/\/$/, ''),
    slackChannelId: value('SLACK_REVIEW_CHANNEL_ID'),
    mergeRequestUserId: value('SLACK_MERGE_REQUEST_USER_ID'),
    mergeRequestText: value('SLACK_MERGE_REQUEST_TEXT', DEFAULT_MERGE_REQUEST_TEXT),
    commentVia: normalize(value('NOTION_COMMENT_VIA', 'mcp')) === 'api' ? 'api' : 'mcp',
    // Without NOTION_API_TOKEN every Notion read and write goes through these Notion MCP tools.
    mcpCommentTool: value('NOTION_MCP_COMMENT_TOOL', `${value('NOTION_MCP_TOOL_PREFIX', 'mcp__notion__notion-')}create-comment`),
    notionMcpModel: value('NOTION_MCP_MODEL', 'haiku'),
    mcpFetchTool: `${value('NOTION_MCP_TOOL_PREFIX', 'mcp__notion__notion-')}fetch`,
    mcpUpdatePageTool: `${value('NOTION_MCP_TOOL_PREFIX', 'mcp__notion__notion-')}update-page`,
    mcpGetCommentsTool: `${value('NOTION_MCP_TOOL_PREFIX', 'mcp__notion__notion-')}get-comments`,
    cleanupAfterDeploy:
      parseBoolean(value('NOTION_CLEANUP_ON_STATUS'), true) &&
      normalize(value('NOTION_CLEANUP_STATUS', DEFAULT_DEPLOYED_STATUS)) ===
        normalize(value('NOTION_DEPLOYED_STATUS', DEFAULT_DEPLOYED_STATUS)),
    commentTimeoutMinutes: parseInteger(value('NOTION_COMMENT_TIMEOUT_MINUTES'), 5),
    mrAuthorId: Number(value('GITLAB_MR_AUTHOR_ID')) || 0,
    portTargets: parseList(value('GITLAB_PORT_TARGETS', 'acceptance,dev')).filter((branch) => branch !== targetBranch),
    dryRun: parseBoolean(getOptionalArg(args, 'dry-run', 'false'), false),
  };
}

function printUsage() {
  print('');
  print('notion mr-watch', colors.cyan);
  print('');
  print('Usage:');
  print('  notion-auto mr-watch [--phase review|deploy|all] [--mr-iid <id>]');
  print('  notion-auto mr-watch --add --mr-iid <id> [--page-id <notion-page-id>] [--worktree <path>] [--qa-file <path>]');
  print('  notion-auto mr-watch --list');
  print('');
  print('One pass over the watched MRs. The bridge runs it on GITLAB_MR_WATCH intervals;');
  print('without the bridge, run it from cron, e.g. */15 * * * * notion-auto mr-watch --workspace <repo>.');
  print('Each review pass also starts watching your own open MRs into GITLAB_TARGET_BRANCH and the');
  print('port targets that nothing registered yet (GITLAB_MR_WATCH_DISCOVER=false turns that off).');
  print('');
  print('Options:');
  print('  --workspace <path>');
  print('  --phase review|deploy|all (default all)');
  print('  --agent cursor|claude (default GITLAB_MR_WATCH_AGENT, then GITLAB_REVIEW_AGENT, then claude)');
  print('  --dry-run true|false');
  print('');
}

async function addWatch(config, args) {
  const iid = getOptionalArg(args, 'mr-iid');
  if (!iid) fail('--add needs --mr-iid <id>.');
  const mr = await gitlabRequest(config, `/projects/${config.projectRef}/merge_requests/${iid}`);
  const branch = String(mr.source_branch || '');
  const worktreeArg = getOptionalArg(args, 'worktree');
  const ticket = await resolveTicketContext({
    workspace: process.cwd(),
    rootWorkspace: config.rootWorkspace,
    branch,
    worktreePath: worktreeArg || process.cwd(),
  });
  const worktreePath = worktreeArg
    ? path.resolve(process.cwd(), worktreeArg)
    : await findWorktreeForBranch(config.rootWorkspace, branch);
  const entry = await registerWatchedMr(config.rootWorkspace, {
    iid,
    url: mr.web_url,
    title: mr.title,
    branch,
    targetBranch: mr.target_branch,
    pageId: getOptionalArg(args, 'page-id') || String(ticket?.pageId || ''),
    worktreePath,
    qaInstructions: await readQaInstructions(getOptionalArg(args, 'qa-file'), process.cwd()),
  });
  print(`Watching MR !${iid} (${branch} -> ${mr.target_branch})`, colors.green);
  print(`  ticket: ${entry.pageId || '(none)'}  worktree: ${entry.worktreePath || '(none)'}`, colors.dim);
}

// Registers our own open MRs that nothing registered yet (opened by hand or by the
// meetric-mr-create skill instead of `notion-auto done`), so review threads get fixed and the
// MR gets merged the same way. MRs into GITLAB_TARGET_BRANCH report the deploy; MRs into a
// port target (dev) are followed like `<branch>-dev` port MRs and never touch the ticket.
async function discoverOwnMrs(config, authorId) {
  if (!authorId) return [];
  const state = await readWatchState(config.rootWorkspace);
  const targets = [config.targetBranch, ...config.portTargets];
  const found = [];
  for (const target of targets) {
    const mrs = await gitlabRequestAll(
      config,
      `/projects/${config.projectRef}/merge_requests?state=opened&author_id=${authorId}&target_branch=${encodeURIComponent(target)}`,
    );
    for (const mr of Array.isArray(mrs) ? mrs : []) found.push(mr);
  }
  const openSources = new Map(found.map((mr) => [`${mr.source_branch}\u0000${mr.target_branch}`, mr]));
  const added = [];
  for (const mr of found) {
    const iid = String(mr.iid || '');
    if (!iid || state.mrs[iid]) continue;
    if (mr.draft || mr.work_in_progress) continue;
    const branch = String(mr.source_branch || '');
    const isMain = mr.target_branch === config.targetBranch;
    // MRs into dev are listed only to find the port of an acceptance MR, not followed themselves.
    if (!isMain && !config.watchPortMrs) continue;
    const worktreePath = isMain ? await findWorktreeForBranch(config.rootWorkspace, branch) : '';
    // A port branch (`fix/foo-dev`, or `fix/foo-acceptance` from the older dev-first flow)
    // belongs to the ticket of `fix/foo`.
    const portSuffix = new RegExp(`-(${targets.map(escapeRegExp).join('|')})$`);
    let ticket = null;
    for (const candidate of [...new Set([branch, branch.replace(portSuffix, '')])]) {
      ticket = await resolveTicketContext({
        workspace: config.rootWorkspace,
        rootWorkspace: config.rootWorkspace,
        branch: candidate,
        worktreePath: worktreePath || path.join(config.rootWorkspace, '.notion', 'no-worktree'),
      }).catch(() => null);
      if (ticket?.pageId) break;
    }
    const pageId = String(ticket?.pageId || '') || notionPageIdFromText(mr.description);
    const entry = {
      iid,
      url: mr.web_url,
      title: mr.title,
      branch,
      targetBranch: mr.target_branch,
      pageId,
      worktreePath,
      discovered: true,
    };
    if (isMain) {
      // Keep an existing `<branch>-dev` MR in step with review fixes; never open a new one here.
      const ports = config.portTargets.filter((target) => openSources.has(`${branch}-${target}\u0000${target}`));
      if (ports.length) {
        entry.portTargets = ports;
        entry.baseBranch = config.targetBranch;
      }
    } else {
      entry.notifyDeploy = false;
    }
    const detail = `ticket: ${entry.pageId || '(none)'}, worktree: ${
      worktreePath || (isMain ? '(none: threads need a person)' : '(port: threads need a person)')
    }${entry.portTargets ? `, keeps ${entry.portTargets.join(', ')} port in step` : ''}`;
    if (config.dryRun) {
      print(`[dry-run] would watch MR !${iid} (${branch} -> ${mr.target_branch}), found on GitLab; ${detail}`, colors.yellow);
      continue;
    }
    await registerWatchedMr(config.rootWorkspace, entry);
    added.push(entry);
    print(`Watching MR !${iid} (${branch} -> ${mr.target_branch}), found on GitLab; ${detail}`, colors.green);
  }
  return added;
}

// The ticket link an MR description carries (meetric-mr-create links it), as a page id.
export function notionPageIdFromText(text) {
  const links = String(text || '').match(/https?:\/\/[^\s)\]>]*notion\.(?:so|site|com)\/[^\s)\]>]*/gi) || [];
  for (const link of links) {
    const id = link.split(/[?#]/)[0].match(/([0-9a-f]{32})$/i) || link.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (id) return id[1].replace(/-/g, '').toLowerCase();
  }
  return '';
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function findWorktreeForBranch(rootWorkspace, branch) {
  const output = await runGit(['worktree', 'list', '--porcelain'], rootWorkspace).catch(() => '');
  let current = '';
  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice(9).trim();
    if (line.trim() === `branch refs/heads/${branch}`) return current;
  }
  return '';
}

async function main(argv = process.argv) {
  const args = parseArgs(argv);
  if (args.help || args.h || args._[0] === 'help') {
    printUsage();
    return 0;
  }
  const config = await resolveConfig(args, resolveWorkspace(argv));
  if (!config.gitlabToken) fail('GITLAB_TOKEN is required for mr-watch.');
  if (!config.projectRef) fail('Could not infer the GitLab project. Set GITLAB_PROJECT_ID.');

  if (args.list) {
    const state = await readWatchState(config.rootWorkspace);
    const rows = Object.values(state.mrs);
    if (rows.length === 0) print('No watched MRs.', colors.dim);
    for (const entry of rows) {
      const kind = entry.notifyDeploy === false ? '  (port)' : '';
      print(`!${entry.iid} ${entry.phase.padEnd(7)} ${entry.branch} -> ${entry.targetBranch}${kind}  fixes=${entry.fixRounds || 0}  ${entry.url || ''}`);
    }
    return 0;
  }
  if (args.add) {
    await addWatch(config, args);
    return 0;
  }

  const phase = normalize(getOptionalArg(args, 'phase', 'all'));
  if (!PHASES.has(phase)) fail('--phase must be review, deploy, or all.');
  if (phase !== 'review' && !config.notionToken && !(await resolveClaudeBinary(config.claudeBin))) {
    fail(
      'The deploy phase needs NOTION_API_TOKEN, or Claude Code with the Notion MCP connected (`claude mcp list`) ' +
        'to read and write the ticket. Install Claude Code or set GITLAB_REVIEW_CLAUDE_BIN.',
    );
  }

  const lockPath = await acquireLock(config.rootWorkspace);
  if (!lockPath) {
    print('Another mr-watch pass is still running; skipping.', colors.dim);
    return 0;
  }
  try {
    const me = await gitlabRequest(config, '/user');
    const meId = Number(me?.id || 0);
    const onlyIid = getOptionalArg(args, 'mr-iid');
    if (config.discover && !onlyIid && phase !== 'deploy') {
      try {
        await discoverOwnMrs(config, config.mrAuthorId || meId);
      } catch (error) {
        print(`Could not list open MRs on GitLab: ${error?.message || error}`, colors.yellow);
      }
    }
    const state = await readWatchState(config.rootWorkspace);
    const entries = Object.values(state.mrs).filter((entry) => !onlyIid || String(entry.iid) === onlyIid);
    for (const entry of entries) {
      entry.handledNotes = entry.handledNotes || {};
      const before = JSON.parse(JSON.stringify(entry));
      const isPort = entry.notifyDeploy === false || (entry.targetBranch && entry.targetBranch !== config.targetBranch);
      if (isPort && !config.watchPortMrs && entry.phase === 'review') {
        entry.phase = 'done';
        entry.unwatchedReason = 'port MRs are not watched (GITLAB_MR_WATCH_PORT_MRS=false)';
        print(`MR !${entry.iid}: ${entry.targetBranch} port MR, no longer watched; it is merged by hand.`, colors.dim);
      }
      // An MR merged during this pass gets its first deploy check on the next deploy pass.
      try {
        if (entry.phase === 'review' && phase !== 'deploy') {
          await reviewPass(config, entry, config.projectRef, meId);
        } else if (entry.phase === 'deploy' && phase !== 'review') {
          await deployPass(config, entry, config.projectRef);
        }
      } catch (error) {
        const message = String(error?.message || error);
        print(`MR !${entry.iid}: ${message}`, colors.yellow);
        if (/could not find user/i.test(message)) {
          print(
            '  The integration token cannot mention NOTION_DEPLOYED_MENTION_IDS (it lacks "Read user information"). ' +
              'With NOTION_COMMENT_VIA=mcp the comment goes through Claude Code and the Notion MCP instead; check ' +
              '`claude mcp list` shows notion connected and see .notion/mr-watch/<iid>.comment.log. ' +
              'Nothing was posted or changed; the next deploy pass retries.',
            colors.yellow,
          );
        }
      }
      // A dry run reports what it would do and keeps the state as it was.
      if (config.dryRun) continue;
      entry.checkedAt = new Date().toISOString();
      // Re-read so a registration made during a long agent run is not lost.
      const latest = await readWatchState(config.rootWorkspace);
      latest.mrs[String(entry.iid)] = mergeEntryChanges(before, entry, latest.mrs[String(entry.iid)]);
      await writeWatchState(config.rootWorkspace, latest);
    }
  } finally {
    await fs.unlink(lockPath).catch(() => {});
  }
  return 0;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      print(`Error: ${error?.message || String(error)}`, colors.red);
      process.exit(1);
    });
}
