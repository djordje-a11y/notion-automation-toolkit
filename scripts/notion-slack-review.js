#!/usr/bin/env node
/**
 * notion slack-review
 *
 * Reviews GitLab MRs when the reviewer is mentioned in a Slack channel (the MR notifier channel):
 * - Each pass reads new messages in SLACK_REVIEW_CHANNEL_ID, thread replies included, and keeps
 *   the ones that mention SLACK_REVIEW_USER_ID and link a GitLab MR (a thread reply takes the MR
 *   from its parent message).
 * - An MR is reviewed only when it is open, not a draft, not authored by the GITLAB_TOKEN owner,
 *   and lists that owner as a reviewer. This drops the notifier's pings about the user's own MRs.
 * - The first mention runs `review-run` unattended with auto-publish. Later mentions run it as a
 *   re-review: the agent replies on its own open threads and resolves the ones that were fixed.
 * - Every pass also checks the reviewed MRs. Once every thread is resolved, the last complete
 *   review covered the current head, and the pipeline passed, the MR is approved
 *   (SLACK_REVIEW_AUTO_APPROVE). A new push with every thread resolved gets a re-review first.
 *
 * State lives in .notion/slack-review.json; a lock file keeps passes from overlapping.
 */

import process from 'process';
import path from 'path';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';

const TOOLKIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REVIEW_SCRIPT = path.resolve(TOOLKIT_ROOT, 'scripts/notion-mr-review.js');
const STATE_FILE = '.notion/slack-review.json';
const LOCK_FILE = '.notion/slack-review.lock';
const LOG_DIR = '.notion/slack-review';
const DEFAULT_LOCAL_ENV_FILES = ['.notion.local', '.env.local', 'scripts/.notion.local'];
const DEFAULT_GITLAB_API_URL = 'https://gitlab.com/api/v4';
const DEFAULT_SLACK_API_URL = 'https://slack.com/api';
const DEFAULT_LOOKBACK_DAYS = 7;
const DEFAULT_AGENT_TIMEOUT_MINUTES = 30;
// Each pass re-reads this much before the previous pass started; `handled` drops the repeats.
const WATERMARK_OVERLAP_SECONDS = 120;
const PIPELINE_OK_STATUSES = new Set(['success', 'manual']);
const MR_URL_RE = /https?:\/\/[^\s|<>"]+?\/-\/merge_requests\/\d+/;
const REVIEW_RESULT_RE = /^REVIEW_RESULT:\s*(complete|incomplete)\b(.*)$/gim;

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
  'GITLAB_API_URL',
  'SLACK_TOKEN',
  'SLACK_API_URL',
  'SLACK_REVIEW_CHANNEL_ID',
  'SLACK_REVIEW_USER_ID',
  'SLACK_REVIEW_LOOKBACK_DAYS',
  'SLACK_REVIEW_AUTO_APPROVE',
  'SLACK_REVIEW_REQUIRE_PIPELINE',
  'SLACK_REVIEW_AGENT_TIMEOUT_MINUTES',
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

async function slackRequest(config, method, params = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== '' && value != null) query.set(key, String(value));
  }
  const response = await fetch(`${config.slackApiUrl}/${method}?${query}`, {
    headers: { Authorization: `Bearer ${config.slackToken}` },
  });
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
    fail(`Slack ${method} failed: ${payload?.error || `HTTP ${response.status}`}`);
  }
  return payload;
}

async function slackMessagesAll(config, method, params) {
  const messages = [];
  let cursor = '';
  for (let page = 0; page < 10; page += 1) {
    const payload = await slackRequest(config, method, { ...params, limit: 200, cursor });
    messages.push(...(Array.isArray(payload.messages) ? payload.messages : []));
    cursor = String(payload.response_metadata?.next_cursor || '');
    if (!cursor) break;
  }
  return messages;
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

async function readState(rootWorkspace) {
  const state = await readJsonFileSafe(path.join(rootWorkspace, STATE_FILE), {});
  return {
    watermarkTs: String(state?.watermarkTs || ''),
    handled: state?.handled && typeof state.handled === 'object' ? state.handled : {},
    mrs: state?.mrs && typeof state.mrs === 'object' ? state.mrs : {},
  };
}

async function writeState(rootWorkspace, state) {
  await writeJsonFile(path.join(rootWorkspace, STATE_FILE), {
    ...state,
    updatedAt: new Date().toISOString(),
  });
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
  const lockPath = path.join(rootWorkspace, LOCK_FILE);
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

// Slack timestamps ("1793189646.165439") lose precision as doubles, so compare them as integers.
function tsValue(ts) {
  const match = String(ts || '').match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return 0n;
  return BigInt(match[1]) * 1_000_000n + BigInt((match[2] || '').padEnd(6, '0').slice(0, 6));
}

function tsFromSeconds(seconds) {
  return `${Math.floor(seconds)}.000000`;
}

function mentionsUser(message, userId) {
  const raw = JSON.stringify({
    text: message?.text,
    blocks: message?.blocks,
    attachments: message?.attachments,
  });
  return raw.includes(`<@${userId}`) || raw.includes(`"user_id":"${userId}"`);
}

function extractMrUrl(message) {
  const raw = [
    message?.text || '',
    JSON.stringify(message?.attachments || []),
    JSON.stringify(message?.blocks || []),
  ].join('\n');
  return raw.match(MR_URL_RE)?.[0] || '';
}

function parseMrUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const match = parsed.pathname.match(/^\/(.+?)\/-\/merge_requests\/(\d+)/);
  if (!match) return null;
  return {
    key: `${match[1]}!${match[2]}`,
    url: `${parsed.origin}/${match[1]}/-/merge_requests/${match[2]}`,
    projectPath: match[1],
    projectRef: encodeURIComponent(match[1]),
    iid: match[2],
  };
}

function mrLabel(entry) {
  return `${entry.projectPath}!${entry.iid}`;
}

function shortSha(sha) {
  return String(sha || '').slice(0, 9);
}

// New messages since the watermark that mention the reviewer, each paired with its thread parent.
async function collectMentions(config, state) {
  const watermark = tsValue(state.watermarkTs);
  const oldest = tsFromSeconds(Date.now() / 1000 - config.lookbackDays * 86_400);
  const parents = await slackMessagesAll(config, 'conversations.history', {
    channel: config.channelId,
    oldest,
  });
  const seen = new Set();
  const mentions = [];
  const consider = (message, parent) => {
    if (!message?.ts || seen.has(message.ts) || state.handled[message.ts]) return;
    if (tsValue(message.ts) <= watermark) return;
    seen.add(message.ts);
    if (message.user === config.slackUserId) return;
    if (!mentionsUser(message, config.slackUserId)) return;
    mentions.push({ message, parent });
  };
  for (const parent of parents) {
    // A reply also sent to the channel is picked up from its thread, where the parent is known.
    if (parent.thread_ts && parent.thread_ts !== parent.ts) continue;
    consider(parent, parent);
    if (Number(parent.reply_count || 0) === 0 || tsValue(parent.latest_reply) <= watermark) continue;
    const replies = await slackMessagesAll(config, 'conversations.replies', {
      channel: config.channelId,
      ts: parent.ts,
      oldest: state.watermarkTs,
    });
    for (const reply of replies) {
      if (reply.ts !== parent.ts) consider(reply, parent);
    }
  }
  return mentions.sort((left, right) => (tsValue(left.message.ts) < tsValue(right.message.ts) ? -1 : 1));
}

function reviewSkipReason(mr, meId) {
  if (mr.state !== 'opened') return `the MR is ${mr.state}`;
  if (mr.draft || mr.work_in_progress) return 'the MR is a draft';
  if (Number(mr.author?.id) === meId) return 'you are the author';
  if (!(mr.reviewers || []).some((user) => Number(user.id) === meId)) return 'you are not a reviewer';
  return '';
}

// A thread counts when it has at least one resolvable (non-system) note.
function isOpenThread(discussion) {
  const resolvable = (discussion?.notes || []).filter((note) => !note.system && note.resolvable);
  return resolvable.length > 0 && !resolvable.every((note) => note.resolved);
}

function readReviewResult(logText) {
  let last = null;
  for (const match of String(logText || '').matchAll(REVIEW_RESULT_RE)) {
    last = { status: match[1].toLowerCase(), detail: String(match[2] || '').trim() };
  }
  return last;
}

// Runs `review-run` for the MR and waits. The review only counts when the agent ends with
// `REVIEW_RESULT: complete`; anything else leaves the head unreviewed, so it is never approved.
async function runReview(config, entry, mr, reReview) {
  const sha = String(mr.sha || '');
  const kind = reReview ? 're-review' : 'review';
  const logPath = path.join(
    config.rootWorkspace,
    LOG_DIR,
    `${entry.projectPath.replace(/[^A-Za-z0-9._-]+/g, '-')}-${entry.iid}.log`,
  );
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  const logFile = await fs.open(logPath, 'a');
  const start = (await logFile.stat()).size;
  await logFile.write(`\n--- ${new Date().toISOString()} ${kind} at ${sha} ---\n`);
  print(
    `${mrLabel(entry)}: starting ${kind} at ${shortSha(sha)}. Log: ${path.relative(config.rootWorkspace, logPath)}`,
    colors.cyan,
  );

  const args = [
    REVIEW_SCRIPT,
    '--dispatch',
    '--workspace',
    config.rootWorkspace,
    '--mr-url',
    entry.url,
    '--auto-publish',
    'true',
    '--re-review',
    String(reReview),
  ];
  if (config.dryRun) args.push('--dry-run', 'true');
  const exitCode = await new Promise((resolve) => {
    // Own process group, so a timeout also stops the agent that review-run starts.
    const child = spawn('node', args, {
      cwd: config.rootWorkspace,
      env: process.env,
      detached: true,
      stdio: ['ignore', logFile.fd, logFile.fd],
    });
    const timer = setTimeout(() => {
      print(`${mrLabel(entry)}: ${kind} timed out after ${config.agentTimeoutMinutes} min; stopping it.`, colors.yellow);
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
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

  entry.lastReviewAt = new Date().toISOString();
  if (config.dryRun) return;
  const handle = await fs.open(logPath, 'r');
  const { size } = await handle.stat();
  const buffer = Buffer.alloc(Math.max(0, size - start));
  await handle.read(buffer, 0, buffer.length, start);
  await handle.close();
  const result = readReviewResult(buffer.toString('utf8'));

  if (exitCode === 0 && result?.status === 'complete') {
    // Comment count after the agent's own posts; a later change means someone answered.
    const after = await gitlabRequest(
      config,
      `/projects/${encodeURIComponent(entry.projectPath)}/merge_requests/${entry.iid}`,
    ).catch(() => null);
    entry.reviewedSha = sha;
    entry.reviewedNotes = Number(after?.user_notes_count ?? mr.user_notes_count ?? 0);
    entry.reviews = Number(entry.reviews || 0) + 1;
    delete entry.failedSha;
    delete entry.lastError;
    print(`${mrLabel(entry)}: ${kind} complete at ${shortSha(sha)}.`, colors.green);
    return;
  }
  entry.failedSha = sha;
  entry.lastError =
    exitCode !== 0
      ? `review-run exited with code ${exitCode}`
      : result
        ? `agent reported an incomplete review ${result.detail}`.trim()
        : 'agent did not report REVIEW_RESULT';
  print(`${mrLabel(entry)}: ${kind} not counted (${entry.lastError}). Mention again to retry.`, colors.yellow);
}

// The bridge runs a pass every minute; a waiting state is printed once, when it changes.
function report(entry, message) {
  if (entry.lastStatus === message) return;
  entry.lastStatus = message;
  print(`${mrLabel(entry)}: ${message}`, colors.dim);
}

// Returns 're-review' when every thread is resolved but the head moved past the reviewed sha.
async function approvalPass(config, entry, meId) {
  const base = `/projects/${encodeURIComponent(entry.projectPath)}/merge_requests/${entry.iid}`;
  const mr = await gitlabRequest(config, base);
  if (mr.state !== 'opened') {
    entry.phase = mr.state;
    print(`${mrLabel(entry)}: ${mr.state}; no longer watched.`, colors.dim);
    return { mr };
  }
  const approvals = await gitlabRequest(config, `${base}/approvals`);
  if ((approvals?.approved_by || []).some((item) => Number(item?.user?.id) === meId)) {
    if (entry.phase !== 'approved') print(`${mrLabel(entry)}: already approved by you.`, colors.dim);
    entry.phase = 'approved';
    return { mr };
  }
  if (entry.phase === 'approved') entry.phase = 'review';

  const discussions = await gitlabRequestAll(config, `${base}/discussions`);
  const open = discussions.filter(isOpenThread).length;
  if (open > 0) {
    report(entry, `${open} open thread(s); waiting.`);
    return { mr };
  }
  if (mr.sha !== entry.reviewedSha) {
    if (mr.sha === entry.failedSha) {
      report(entry, `last review of ${shortSha(mr.sha)} failed (${entry.lastError}); waiting for a mention.`);
      return { mr };
    }
    return { mr, next: 're-review' };
  }
  const pipeline = String(mr.head_pipeline?.status || '');
  if (config.requirePipeline && pipeline && !PIPELINE_OK_STATUSES.has(pipeline)) {
    report(entry, `threads resolved, pipeline is ${pipeline}; waiting.`);
    return { mr };
  }
  if (!config.autoApprove) {
    report(entry, `ready to approve at ${shortSha(mr.sha)} (SLACK_REVIEW_AUTO_APPROVE=false).`);
    return { mr };
  }
  if (config.dryRun) {
    print(`[dry-run] would approve ${mrLabel(entry)} at ${shortSha(mr.sha)}`, colors.yellow);
    return { mr };
  }
  // `sha` makes GitLab refuse the approval if someone pushed since this check.
  await gitlabRequest(config, `${base}/approve`, { method: 'POST', body: { sha: mr.sha } });
  entry.phase = 'approved';
  entry.approvedSha = mr.sha;
  entry.approvedAt = new Date().toISOString();
  print(`${mrLabel(entry)}: every thread resolved; approved at ${shortSha(mr.sha)}.`, colors.green);
  return { mr };
}

async function checkMr(config, entry, meId) {
  const first = await approvalPass(config, entry, meId);
  if (first.next !== 're-review') return;
  print(`${mrLabel(entry)}: new commits since the last review and no open thread; re-reviewing.`, colors.cyan);
  await runReview(config, entry, first.mr, true);
  await approvalPass(config, entry, meId);
}

function ensureEntry(state, ref, mr) {
  const previous = state.mrs[ref.key] || {};
  const entry = {
    phase: 'review',
    reviews: 0,
    registeredAt: new Date().toISOString(),
    ...previous,
    key: ref.key,
    url: ref.url,
    projectPath: ref.projectPath,
    iid: ref.iid,
    title: String(mr.title || previous.title || ''),
  };
  if (entry.phase !== 'approved') entry.phase = 'review';
  state.mrs[ref.key] = entry;
  return entry;
}

async function handleMention(config, state, meId, ref, sources) {
  const mr = await gitlabRequest(config, `/projects/${ref.projectRef}/merge_requests/${ref.iid}`);
  const skip = reviewSkipReason(mr, meId);
  if (skip) {
    print(`${ref.key}: mention ignored, ${skip}.`, colors.dim);
    return null;
  }
  const previous = state.mrs[ref.key];
  if (
    previous?.reviewedSha === mr.sha &&
    Number(previous.reviewedNotes) === Number(mr.user_notes_count) &&
    !sources.includes('manual')
  ) {
    print(`${ref.key}: mentioned again, but nothing changed since the last review; skipped.`, colors.dim);
    return previous;
  }
  const known = Boolean(previous?.reviews);
  const entry = ensureEntry(state, ref, mr);
  entry.lastMentionTs = sources[sources.length - 1];
  delete entry.lastStatus;
  print(`${ref.key}: ${sources.includes('manual') ? 'review requested by hand' : 'mentioned in Slack'} (${mr.title}).`, colors.cyan);
  await runReview(config, entry, mr, known);
  return entry;
}

function pruneState(state, config) {
  const cutoff = tsValue(tsFromSeconds(Date.now() / 1000 - config.lookbackDays * 86_400));
  for (const ts of Object.keys(state.handled)) {
    if (tsValue(ts) < cutoff) delete state.handled[ts];
  }
  for (const [key, entry] of Object.entries(state.mrs)) {
    if (['merged', 'closed', 'locked'].includes(entry.phase)) delete state.mrs[key];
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
  return {
    rootWorkspace,
    envSource: loaded.source,
    gitlabToken: value('GITLAB_TOKEN'),
    gitlabApiUrl: value('GITLAB_API_URL', DEFAULT_GITLAB_API_URL).replace(/\/$/, ''),
    slackToken: value('SLACK_TOKEN'),
    slackApiUrl: value('SLACK_API_URL', DEFAULT_SLACK_API_URL).replace(/\/$/, ''),
    channelId: value('SLACK_REVIEW_CHANNEL_ID'),
    slackUserId: value('SLACK_REVIEW_USER_ID'),
    lookbackDays: parseInteger(value('SLACK_REVIEW_LOOKBACK_DAYS'), DEFAULT_LOOKBACK_DAYS),
    autoApprove: parseBoolean(value('SLACK_REVIEW_AUTO_APPROVE'), true),
    requirePipeline: parseBoolean(value('SLACK_REVIEW_REQUIRE_PIPELINE'), true),
    agentTimeoutMinutes: parseInteger(value('SLACK_REVIEW_AGENT_TIMEOUT_MINUTES'), DEFAULT_AGENT_TIMEOUT_MINUTES),
    dryRun: parseBoolean(getOptionalArg(args, 'dry-run', 'false'), false),
  };
}

function printUsage() {
  print('');
  print('notion slack-review', colors.cyan);
  print('');
  print('Usage:');
  print('  notion-auto slack-review                 one pass: new Slack mentions, then approvals');
  print('  notion-auto slack-review --check         verify the Slack and GitLab tokens and channel access');
  print('  notion-auto slack-review --list          show the MRs being followed');
  print('  notion-auto slack-review --mr-url <url>  review one MR now, as if you were mentioned');
  print('');
  print('The bridge runs a pass every SLACK_REVIEW_INTERVAL_SECONDS when SLACK_REVIEW_WATCH=true;');
  print('without the bridge, run it from cron, e.g. * * * * * notion-auto slack-review --workspace <repo>.');
  print('The first pass only records where to start; --since-hours <n> also picks up older mentions.');
  print('');
  print('Options:');
  print('  --workspace <path>');
  print('  --since-hours <n>   (first pass only)');
  print('  --dry-run true|false');
  print('');
}

async function runCheck(config) {
  let ok = true;
  const report = (passed, label, detail) => {
    if (!passed) ok = false;
    print(`[${passed ? 'OK' : 'FAIL'}] ${label}${detail ? `: ${detail}` : ''}`, passed ? colors.green : colors.red);
  };
  try {
    const auth = await slackRequest(config, 'auth.test');
    report(true, 'SLACK_TOKEN', `${auth.user || auth.bot_id || 'token'} in ${auth.team || 'workspace'}`);
  } catch (error) {
    report(false, 'SLACK_TOKEN', error.message);
  }
  try {
    await slackRequest(config, 'conversations.history', { channel: config.channelId, limit: 1 });
    report(true, 'SLACK_REVIEW_CHANNEL_ID', `can read ${config.channelId}`);
  } catch (error) {
    report(false, 'SLACK_REVIEW_CHANNEL_ID', `${error.message} (user tokens need groups:history for private channels; bot tokens must be invited)`);
  }
  try {
    const me = await gitlabRequest(config, '/user');
    report(true, 'GITLAB_TOKEN', `@${me.username} (approvals and comments are made as this user)`);
  } catch (error) {
    report(false, 'GITLAB_TOKEN', error.message);
  }
  return ok ? 0 : 1;
}

async function main(argv = process.argv) {
  const args = parseArgs(argv);
  if (args.help || args.h || args._[0] === 'help') {
    printUsage();
    return 0;
  }
  const config = await resolveConfig(args, resolveWorkspace(argv));
  if (!config.gitlabToken) fail('GITLAB_TOKEN is required for slack-review.');

  const state = await readState(config.rootWorkspace);
  if (args.list) {
    const rows = Object.values(state.mrs);
    if (rows.length === 0) print('No MRs followed from Slack.', colors.dim);
    for (const entry of rows) {
      print(
        `${mrLabel(entry)} ${String(entry.phase).padEnd(8)} reviews=${entry.reviews || 0} reviewed=${shortSha(entry.reviewedSha) || '-'}` +
          `${entry.lastError ? `  last error: ${entry.lastError}` : ''}  ${entry.title || ''}`,
      );
    }
    return 0;
  }

  if (args.check) return runCheck(config);
  const manualUrl = getOptionalArg(args, 'mr-url');
  if (!manualUrl) {
    if (!config.slackToken) fail('SLACK_TOKEN is required for slack-review.');
    if (!config.channelId) fail('SLACK_REVIEW_CHANNEL_ID is required for slack-review.');
    if (!config.slackUserId) fail('SLACK_REVIEW_USER_ID is required for slack-review.');
  }

  const lockPath = await acquireLock(config.rootWorkspace);
  if (!lockPath) {
    print('Another slack-review pass is still running; skipping.', colors.dim);
    return 0;
  }
  try {
    const me = await gitlabRequest(config, '/user');
    const meId = Number(me?.id || 0);
    const passStart = Date.now() / 1000;
    const save = async () => {
      pruneState(state, config);
      await writeState(config.rootWorkspace, state);
    };

    if (manualUrl) {
      const ref = parseMrUrl(manualUrl);
      if (!ref) fail(`Not a GitLab merge request URL: ${manualUrl}`);
      const entry = await handleMention(config, state, meId, ref, ['manual']);
      if (entry) await checkMr(config, entry, meId);
      await save();
      return 0;
    }

    if (!state.watermarkTs) {
      const sinceHours = Number(getOptionalArg(args, 'since-hours', '0')) || 0;
      state.watermarkTs = tsFromSeconds(passStart - sinceHours * 3600);
      if (sinceHours <= 0) {
        print('slack-review: first pass; mentions from now on will be reviewed.', colors.green);
        await save();
        return 0;
      }
      print(`slack-review: first pass; picking up mentions from the last ${sinceHours}h.`, colors.green);
    }

    const mentions = await collectMentions(config, state);
    const byMr = new Map();
    for (const { message, parent } of mentions) {
      state.handled[message.ts] = true;
      const ref = parseMrUrl(extractMrUrl(message) || extractMrUrl(parent));
      if (!ref) {
        print(`Mention ${message.ts} links no GitLab MR; ignored.`, colors.dim);
        continue;
      }
      if (!byMr.has(ref.key)) byMr.set(ref.key, { ref, sources: [] });
      byMr.get(ref.key).sources.push(message.ts);
    }

    const reviewedNow = new Set();
    for (const { ref, sources } of byMr.values()) {
      try {
        const entry = await handleMention(config, state, meId, ref, sources);
        if (entry) reviewedNow.add(ref.key);
      } catch (error) {
        print(`${ref.key}: ${error?.message || error}`, colors.yellow);
      }
      await save();
    }

    for (const entry of Object.values(state.mrs)) {
      if (!entry.reviewedSha && !reviewedNow.has(entry.key)) continue;
      try {
        if (reviewedNow.has(entry.key)) await approvalPass(config, entry, meId);
        else await checkMr(config, entry, meId);
      } catch (error) {
        print(`${mrLabel(entry)}: ${error?.message || error}`, colors.yellow);
      }
      entry.checkedAt = new Date().toISOString();
      await save();
    }

    const next = tsFromSeconds(passStart - WATERMARK_OVERLAP_SECONDS);
    if (tsValue(next) > tsValue(state.watermarkTs)) state.watermarkTs = next;
    await save();
  } finally {
    await fs.unlink(lockPath).catch(() => {});
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    print(`Error: ${error?.message || String(error)}`, colors.red);
    process.exit(1);
  });
