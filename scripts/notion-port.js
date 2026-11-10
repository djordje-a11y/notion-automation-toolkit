#!/usr/bin/env node
/**
 * Port the current ticket branch onto one branch per target (default: acceptance, dev).
 *
 * - detects the base the ticket branch was cut from (preferred NOTION_AGENT_GIT_BASE_BRANCH, default acceptance)
 * - for every target other than that base: branch `<source>-<target>` cut from latest `<target>`
 *   (an acceptance-based ticket branch gets one port: `<source>-dev`)
 * - cherry-picks the commits that are on the source branch and not on its base; re-running
 *   picks only the commits the port branch does not have yet and reuses the open MR
 * - pushes and opens a GitLab MR into each target
 * - assigns GITLAB_ACCEPTANCE_REVIEWER_IDS (fallback GITLAB_REVIEWER_IDS) on every port MR
 * - sets the Notion ticket status only when NOTION_DEPLOYING_STATUS / --set-status is given
 */

import process from 'process';
import path from 'path';
import fs from 'fs/promises';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import {
  buildTicketAwareMrDescription,
  resolveMrDescriptionArg,
  resolveTicketContext,
} from './notion-mr-description.js';

const DEFAULT_GIT_REMOTE = 'origin';
export const DEFAULT_BASE_BRANCH = 'acceptance';
export const DEFAULT_PORT_TARGETS = ['acceptance', 'dev'];
const DEFAULT_STATUS = '';
const DEFAULT_STATUS_PROPERTY = 'Status';
const DEFAULT_GITLAB_API_URL = 'https://gitlab.com/api/v4';
const DEFAULT_NOTION_API_URL = 'https://api.notion.com/v1';
const DEFAULT_NOTION_API_VERSION = '2022-06-28';
const DEFAULT_LOCAL_ENV_FILES = ['.notion.local', '.env.local', 'scripts/.notion.local'];
const PROTECTED_BRANCHES = new Set(['dev', 'acceptance', 'main', 'master']);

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
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = normalize(value);
  if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false;
  return fallback;
}

export function parseReviewerIds(value) {
  const raw = String(value || '').trim();
  if (!raw) return [];
  const parts = raw.split(',').map((item) => item.trim()).filter(Boolean);
  if (parts.length === 0) return [];
  if (parts.some((item) => !/^\d+$/.test(item))) {
    fail('Reviewer IDs must be positive numeric GitLab user IDs separated by commas.');
  }
  const ids = parts.map((item) => Number(item));
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    fail('Reviewer IDs must be positive numeric GitLab user IDs separated by commas.');
  }
  return [...new Set(ids)];
}

export function parsePortTargets(value) {
  const raw = String(value || '').trim();
  if (!raw) return [...DEFAULT_PORT_TARGETS];
  const targets = [
    ...new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  if (targets.length === 0) return [...DEFAULT_PORT_TARGETS];
  for (const target of targets) {
    if (/\s/.test(target)) fail(`GITLAB_PORT_TARGETS entry is invalid: '${target}'.`);
  }
  return targets;
}

export function buildPortBranch(sourceBranch, targetBranch) {
  const source = String(sourceBranch || '').trim();
  const target = String(targetBranch || '').trim();
  if (!source) fail('Source branch is empty.');
  if (!target) fail('Port target branch is empty.');
  return `${source}-${target.replace(/\//g, '-')}`;
}

export function portBranchSuffix(targetBranch) {
  return `-${String(targetBranch || '').trim().replace(/\//g, '-')}`;
}

export function sanitizeBranchForPath(branch) {
  const raw = String(branch || '').trim() || 'port';
  let value = raw.replace(/[/\\:*?"<>|]+/g, '-');
  value = value.replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (value.length > 180) value = value.slice(0, 180).replace(/-+$/g, '');
  return value || 'port';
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
  const value = String(args[key] || '').trim();
  return value || fallback;
}

function resolveWorkspaceFromArgv(argv = process.argv, envWorkspace = '') {
  let cliCandidate = '';
  for (let i = 2; i < argv.length; i += 1) {
    const token = String(argv[i] || '');
    if (token === '--workspace') {
      const next = String(argv[i + 1] || '').trim();
      if (next && !next.startsWith('--')) cliCandidate = next;
      break;
    }
    if (token.startsWith('--workspace=')) {
      cliCandidate = token.slice('--workspace='.length).trim();
      break;
    }
  }
  const selected = cliCandidate || String(envWorkspace || '').trim();
  if (!selected) return process.cwd();
  return path.isAbsolute(selected) ? selected : path.resolve(process.cwd(), selected);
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
    const normalizedLine = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = normalizedLine.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = normalizedLine.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    entries[key] = stripOptionalQuotes(normalizedLine.slice(eqIndex + 1));
  }
  return entries;
}

function uniqueNonEmpty(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const normalizedValue = String(value || '').trim();
    if (!normalizedValue || seen.has(normalizedValue)) continue;
    seen.add(normalizedValue);
    out.push(normalizedValue);
  }
  return out;
}

async function loadEnvValues(args, workspace, rootWorkspace) {
  const explicitRaw = getOptionalArg(args, 'env-file');
  const explicit = explicitRaw
    ? path.isAbsolute(explicitRaw)
      ? explicitRaw
      : path.resolve(workspace, explicitRaw)
    : '';
  const candidates = uniqueNonEmpty([
    explicit,
    ...DEFAULT_LOCAL_ENV_FILES.map((file) => path.resolve(workspace, file)),
    ...DEFAULT_LOCAL_ENV_FILES.map((file) => path.resolve(rootWorkspace, file)),
  ]);
  const keys = [
    'GITLAB_TOKEN',
    'GITLAB_PROJECT_ID',
    'GITLAB_API_URL',
    'GITLAB_REMOTE',
    'GITLAB_PORT_TARGETS',
    'GITLAB_ACCEPTANCE_REVIEWER_IDS',
    'GITLAB_REVIEWER_IDS',
    'NOTION_AGENT_GIT_REMOTE',
    'NOTION_AGENT_GIT_BASE_BRANCH',
    'NOTION_API_TOKEN',
    'NOTION_API_URL',
    'NOTION_API_VERSION',
    'NOTION_STATUS_PROPERTY',
    'NOTION_DEPLOYING_STATUS',
  ];
  const values = {};
  let source = '';
  for (const candidate of candidates) {
    let content = '';
    try {
      content = await fs.readFile(candidate, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseEnvText(content);
    if (!source && keys.some((key) => parsed[key])) source = candidate;
    for (const key of keys) {
      if (!values[key] && parsed[key]) values[key] = parsed[key];
    }
  }
  return { values, source };
}

async function runCommandCapture(binary, args, options = {}) {
  const cwd = String(options.cwd || process.cwd());
  const env = { ...process.env, ...(options.env || {}) };
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(binary, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.stdout) child.stdout.on('data', (chunk) => (stdout += String(chunk || '')));
    if (child.stderr) child.stderr.on('data', (chunk) => (stderr += String(chunk || '')));
    child.on('error', (error) => reject(error));
    child.on('exit', (code, signal) =>
      resolve({
        code: Number(code || 0),
        signal: signal || '',
        stdout,
        stderr,
      }),
    );
  });
}

async function runGit(args, cwd, extraEnv = null) {
  const result = await runCommandCapture('git', args, { cwd, env: extraEnv || undefined });
  if (result.signal) fail(`git ${args.join(' ')} terminated by signal ${result.signal}`);
  if (result.code !== 0) {
    const details = String(result.stderr || result.stdout || '').trim();
    fail(`git ${args.join(' ')} failed: ${details || `exit code ${result.code}`}`);
  }
  return String(result.stdout || '').trim();
}

async function gitOk(args, cwd) {
  const result = await runCommandCapture('git', args, { cwd });
  return result.code === 0 && !result.signal;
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

function parseGitlabProjectPath(remoteUrlRaw) {
  const remoteUrl = String(remoteUrlRaw || '').trim();
  if (!remoteUrl) return '';
  const sshMatch = remoteUrl.match(/^[^@]+@([^:]+):(.+)$/);
  if (sshMatch) return String(sshMatch[2] || '').replace(/\.git$/i, '').trim();
  try {
    const asUrl = new URL(remoteUrl);
    return String(asUrl.pathname || '').replace(/^\/+/, '').replace(/\.git$/i, '').trim();
  } catch {
    return '';
  }
}

function inferGitlabApiUrl(remoteUrlRaw) {
  const remoteUrl = String(remoteUrlRaw || '').trim();
  if (!remoteUrl) return DEFAULT_GITLAB_API_URL;
  const sshMatch = remoteUrl.match(/^[^@]+@([^:]+):(.+)$/);
  if (sshMatch) return `https://${String(sshMatch[1] || '').trim()}/api/v4`;
  try {
    const asUrl = new URL(remoteUrl);
    return `${asUrl.protocol}//${asUrl.host}/api/v4`;
  } catch {
    return DEFAULT_GITLAB_API_URL;
  }
}

function buildGitlabAuthHeader(token) {
  const raw = String(token || '').trim();
  if (raw.startsWith('glpat-')) return { 'PRIVATE-TOKEN': raw };
  return { Authorization: `Bearer ${raw}` };
}

async function gitlabRequest(config, endpointPath, { method = 'GET', body = null } = {}) {
  const endpoint = endpointPath.startsWith('/')
    ? `${config.gitlabApiUrl}${endpointPath}`
    : `${config.gitlabApiUrl}/${endpointPath}`;
  const response = await fetch(endpoint, {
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

async function resolveGitlabCurrentUserId(config) {
  const me = await gitlabRequest(config, '/user');
  const id = Number(me?.id || 0);
  if (!id) fail('Could not resolve the GitLab user to assign as MR assignee.');
  return id;
}

function mrCreatorAssigneeBody(mr) {
  const authorId = Number(mr?.author?.id || 0);
  return authorId ? { assignee_ids: [authorId] } : {};
}

async function notionRequest(config, endpointPath, { method = 'GET', body = null } = {}) {
  const endpoint = endpointPath.startsWith('/')
    ? `${config.notionApiUrl}${endpointPath}`
    : `${config.notionApiUrl}/${endpointPath}`;
  const response = await fetch(endpoint, {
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

function findPropertyByName(properties, name) {
  if (!properties || typeof properties !== 'object') return null;
  const target = String(name || '').trim().toLowerCase();
  if (!target) return null;
  for (const [propertyName, propertyValue] of Object.entries(properties)) {
    if (String(propertyName || '').trim().toLowerCase() !== target) continue;
    return { name: propertyName, value: propertyValue || null };
  }
  return null;
}

function statusTextFromProperty(property) {
  const type = String(property?.type || '').trim();
  if (type === 'status') return String(property?.status?.name || '').trim();
  if (type === 'select') return String(property?.select?.name || '').trim();
  return '';
}

export async function updateNotionStatus(config) {
  const targetStatus = String(config.setStatus || '').trim();
  if (!targetStatus) return { updated: false, reason: 'empty status' };
  if (config.dryRun) {
    return { updated: null, statusValue: targetStatus, dryRun: true };
  }
  if (!config.pageId) {
    fail(
      'Could not resolve the Notion page id for this branch. Re-run with --page-id <notion-page-id>.',
    );
  }
  if (!config.notionToken) {
    fail('NOTION_API_TOKEN is required to set the ticket status.');
  }

  const page = await notionRequest(config, `/pages/${encodeURIComponent(config.pageId)}`, {
    method: 'GET',
  });
  const match = findPropertyByName(page?.properties, config.statusPropertyName);
  if (!match?.value) {
    fail(
      `Status property "${config.statusPropertyName}" not found on the ticket. Set NOTION_STATUS_PROPERTY or --status-property.`,
    );
  }
  const type = String(match.value.type || '').trim();
  const current = statusTextFromProperty(match.value);
  if (normalize(current) === normalize(targetStatus)) {
    return { updated: false, reason: 'already set', statusValue: targetStatus };
  }
  let payload = null;
  if (type === 'status') payload = { status: { name: targetStatus } };
  else if (type === 'select') payload = { select: { name: targetStatus } };
  else {
    fail(
      `Property "${match.name}" has unsupported type "${type}". Supported types: status, select.`,
    );
  }
  await notionRequest(config, `/pages/${encodeURIComponent(config.pageId)}`, {
    method: 'PATCH',
    body: { properties: { [match.name]: payload } },
  });
  return { updated: true, statusValue: targetStatus, statusPropertyName: match.name };
}

function parseWorktreePorcelain(output) {
  const entries = [];
  let current = null;
  for (const line of String(output || '').split(/\r?\n/)) {
    const raw = String(line || '').trim();
    if (!raw) continue;
    if (raw.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: raw.slice('worktree '.length).trim(), branchRef: '' };
      continue;
    }
    if (!current) continue;
    if (raw.startsWith('branch ')) current.branchRef = raw.slice('branch '.length).trim();
  }
  if (current) entries.push(current);
  return entries;
}

function stateFilePath(rootWorkspace) {
  return path.join(rootWorkspace, '.notion', 'port-state.json');
}

async function readPortState(rootWorkspace) {
  try {
    const raw = await fs.readFile(stateFilePath(rootWorkspace), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ports: {} };
    if (!parsed.ports || typeof parsed.ports !== 'object') parsed.ports = {};
    return parsed;
  } catch {
    return { ports: {} };
  }
}

async function writePortRecord(rootWorkspace, portBranch, record) {
  const filePath = stateFilePath(rootWorkspace);
  const state = await readPortState(rootWorkspace);
  state.ports[portBranch] = { ...record, updatedAt: new Date().toISOString() };
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function conflictInstructions({ worktreePath, portBranch, sourceBranch, targetBranch, failedSha }) {
  return [
    `Cherry-pick stopped on ${failedSha} in ${worktreePath} (${portBranch}).`,
    `The source branch ${sourceBranch} was left unchanged. Apply the same fix on the ${targetBranch} port branch:`,
    `1. cd "${worktreePath}"`,
    `2. Resolve the conflicts, or recreate the same change if ${targetBranch} differs.`,
    '3. git add the resolved files, then `git cherry-pick --continue` (or commit your own fix if you aborted the cherry-pick).',
    `4. Re-run from the source branch ${sourceBranch}: notion-auto done`,
    '   If you already committed the port fix yourself: notion-auto done --accept-port-as-is true',
    'Do not change the ticket status until that command finishes.',
  ].join('\n');
}

function hasUnmergedEntries(statusText) {
  return String(statusText || '')
    .split(/\r?\n/)
    .some((line) => /^(UU|AA|DD|AU|UA|DU|UD)/.test(line));
}

async function cherryPickInProgress(cwd) {
  const gitPath = await runGit(['rev-parse', '--git-path', 'CHERRY_PICK_HEAD'], cwd);
  const absolute = path.isAbsolute(gitPath) ? gitPath : path.resolve(cwd, gitPath);
  try {
    await fs.access(absolute);
    return true;
  } catch {
    return false;
  }
}

export async function fetchBranches(workspace, remote, branches) {
  await runGit(['fetch', remote, ...uniqueNonEmpty(branches)], workspace);
}

// Picks the candidate the branch is closest to, so tickets cut from dev before the
// main-first switch keep porting only their own commits.
export async function detectBaseBranch({ workspace, remote, candidates }) {
  let best = null;
  for (const candidate of uniqueNonEmpty(candidates)) {
    const ref = `${remote}/${candidate}`;
    if (!(await gitOk(['rev-parse', '--verify', '--quiet', ref], workspace))) continue;
    const count = Number.parseInt(
      await runGit(['rev-list', '--count', `${ref}..HEAD`], workspace),
      10,
    );
    if (!Number.isFinite(count)) continue;
    if (!best || count < best.count) best = { branch: candidate, count };
  }
  if (!best) {
    fail(
      `None of the base branch candidates exist on ${remote}: ${uniqueNonEmpty(candidates).join(', ')}.`,
    );
  }
  return best.branch;
}

async function listSourceCommits(workspace, remote, baseBranch) {
  const remoteBase = `${remote}/${baseBranch}`;
  const hasBase = await gitOk(['rev-parse', '--verify', '--quiet', remoteBase], workspace);
  if (!hasBase) {
    fail(
      `Remote-tracking branch '${remoteBase}' was not found. Fetch latest ${baseBranch} before porting.`,
    );
  }
  const base = await runGit(['merge-base', remoteBase, 'HEAD'], workspace);
  const raw = await runGit(['rev-list', '--reverse', `${base}..HEAD`], workspace);
  const shas = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (shas.length === 0) {
    fail(`Nothing to port. '${remoteBase}..HEAD' has no commits.`);
  }
  for (const sha of shas) {
    const parents = await runGit(['rev-list', '--parents', '-n', '1', sha], workspace);
    const parts = parents.split(/\s+/).filter(Boolean);
    if (parts.length > 2) {
      fail(
        `Commit ${sha} is a merge commit. Port that change manually on each port branch, commit it, then re-run with --accept-port-as-is true.`,
      );
    }
  }
  return shas;
}

async function commitsAlreadyOnBranch(workspace, upstreamRef) {
  const cherry = await runGit(['cherry', upstreamRef, 'HEAD'], workspace);
  const equivalent = new Set();
  for (const line of cherry.split(/\r?\n/)) {
    const match = line.match(/^-\s+([0-9a-f]+)/i);
    if (match) equivalent.add(match[1]);
  }
  return equivalent;
}

async function commitsMissingFromRef(workspace, upstreamRef, shas) {
  const equivalent = await commitsAlreadyOnBranch(workspace, upstreamRef);
  const missing = [];
  for (const sha of shas) {
    if (equivalent.has(sha)) continue;
    const contained = await gitOk(['merge-base', '--is-ancestor', sha, upstreamRef], workspace);
    if (contained) continue;
    missing.push(sha);
  }
  return missing;
}

// `cherry-pick -x` trailers survive conflict resolution, unlike patch ids.
async function commitsRecordedOnPortBranch(workspace, targetRef, portBranch) {
  const messages = await runGit(['log', '--format=%B', `${targetRef}..${portBranch}`], workspace);
  const recorded = new Set();
  for (const match of messages.matchAll(/cherry picked from commit ([0-9a-f]{40})/gi)) {
    recorded.add(match[1].toLowerCase());
  }
  return recorded;
}

function portRootPath(rootWorkspace) {
  const repoName = path.basename(rootWorkspace) || 'repo';
  return path.resolve(rootWorkspace, '..', `${repoName}-ports`);
}

function portWorktreePath(rootWorkspace, portBranch) {
  return path.resolve(portRootPath(rootWorkspace), sanitizeBranchForPath(portBranch));
}

async function ensurePortWorktree({ workspace, remote, targetBranch, portBranch, worktreePath }) {
  const entries = parseWorktreePorcelain(
    await runGit(['worktree', 'list', '--porcelain'], workspace),
  );
  const branchRef = `refs/heads/${portBranch}`;
  const existing = entries.find((entry) => entry.branchRef === branchRef);
  if (existing?.path) {
    try {
      await fs.access(existing.path);
      return existing.path;
    } catch {
      await runGit(['worktree', 'prune'], workspace);
    }
  }

  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  let occupied = false;
  try {
    await fs.access(worktreePath);
    occupied = true;
  } catch {
    occupied = false;
  }
  if (occupied) {
    const names = await fs.readdir(worktreePath);
    if (names.length > 0) {
      fail(`Port path already exists and is not the ${portBranch} worktree: ${worktreePath}`);
    }
    await fs.rmdir(worktreePath);
  }

  const localExists = await gitOk(['show-ref', '--verify', '--quiet', branchRef], workspace);
  const remoteRef = `refs/remotes/${remote}/${portBranch}`;
  const remoteExists = await gitOk(['show-ref', '--verify', '--quiet', remoteRef], workspace);
  if (localExists) {
    await runGit(['worktree', 'add', worktreePath, portBranch], workspace);
  } else if (remoteExists) {
    await runGit(
      ['worktree', 'add', '-b', portBranch, worktreePath, `${remote}/${portBranch}`],
      workspace,
    );
  } else {
    const targetRef = `${remote}/${targetBranch}`;
    const hasTarget = await gitOk(['rev-parse', '--verify', '--quiet', targetRef], workspace);
    if (!hasTarget) {
      fail(`Remote-tracking branch '${targetRef}' was not found.`);
    }
    await runGit(['worktree', 'add', '-b', portBranch, worktreePath, targetRef], workspace);
  }
  return worktreePath;
}

async function openPortMr(config, targetBranch, portBranch, portWorkspace) {
  const remoteUrl = await runGit(['remote', 'get-url', config.remote], config.workspace);
  const gitlabApiUrl = config.gitlabApiUrl || inferGitlabApiUrl(remoteUrl);
  const projectRef =
    config.gitlabProjectId || encodeURIComponent(parseGitlabProjectPath(remoteUrl) || '');
  if (!projectRef) {
    fail('Could not infer the GitLab project. Set GITLAB_PROJECT_ID in .notion.local.');
  }
  const requestConfig = { ...config, gitlabApiUrl };
  const generated =
    config.mrTitle && config.mrDescription
      ? null
      : await buildTicketAwareMrDescription({
          workspace: portWorkspace,
          rootWorkspace: config.rootWorkspace,
          branch: portBranch,
          remote: config.remote,
          targetBranch,
          runGit,
        });
  const title = config.mrTitle || generated?.title || `${portBranch} -> ${targetBranch}`;
  const description = config.mrDescription || generated?.description || '';

  if (config.dryRun) {
    return { mrUrl: '', mrIid: null, mrCreated: null, title, description };
  }

  const existing = await gitlabRequest(
    requestConfig,
    `/projects/${projectRef}/merge_requests?state=opened&source_branch=${encodeURIComponent(
      portBranch,
    )}&target_branch=${encodeURIComponent(targetBranch)}`,
  );
  const existingMr = Array.isArray(existing) ? existing[0] : null;
  if (existingMr) {
    const mrIid = Number(existingMr.iid || 0) || null;
    if (!mrIid) fail(`Existing ${targetBranch} MR is missing its IID.`);
    const updated = await gitlabRequest(
      requestConfig,
      `/projects/${projectRef}/merge_requests/${mrIid}`,
      {
        method: 'PUT',
        body: { reviewer_ids: config.reviewerIds, ...mrCreatorAssigneeBody(existingMr) },
      },
    );
    return {
      mrUrl: String(updated.web_url || existingMr.web_url || '').trim(),
      mrIid,
      mrCreated: false,
      title,
      description,
    };
  }

  const creatorId = await resolveGitlabCurrentUserId(requestConfig);
  const created = await gitlabRequest(requestConfig, `/projects/${projectRef}/merge_requests`, {
    method: 'POST',
    body: {
      source_branch: portBranch,
      target_branch: targetBranch,
      title,
      description,
      assignee_ids: [creatorId],
      reviewer_ids: config.reviewerIds,
      remove_source_branch: false,
    },
  });
  return {
    mrUrl: String(created.web_url || '').trim(),
    mrIid: Number(created.iid || 0) || null,
    mrCreated: true,
    title,
    description,
  };
}

async function portToTarget(config, { sourceBranch, sourceCommits, targetBranch }) {
  const portBranch = buildPortBranch(sourceBranch, targetBranch);
  await runGit(['check-ref-format', '--branch', portBranch], config.workspace);
  await runCommandCapture(
    'git',
    ['fetch', config.remote, `refs/heads/${portBranch}:refs/remotes/${config.remote}/${portBranch}`],
    { cwd: config.workspace },
  );

  const targetRef = `${config.remote}/${targetBranch}`;
  const hasTarget = await gitOk(['rev-parse', '--verify', '--quiet', targetRef], config.workspace);
  if (!hasTarget) {
    fail(`Remote-tracking branch '${targetRef}' was not found.`);
  }
  const missingOnTarget = await commitsMissingFromRef(config.workspace, targetRef, sourceCommits);
  const result = {
    targetBranch,
    portBranch,
    skippedBecauseAlreadyOnTarget: false,
    commitsPorted: [],
    mrUrl: '',
    mrIid: null,
    mrCreated: false,
    worktreePath: '',
  };

  if (missingOnTarget.length === 0) {
    print(`${targetBranch} already contains these commits. Skipping the ${portBranch} MR.`, colors.yellow);
    return { ...result, skippedBecauseAlreadyOnTarget: true };
  }

  const plannedPath = portWorktreePath(config.rootWorkspace, portBranch);
  if (config.dryRun) {
    print(`[dry-run] ${targetBranch} port branch: ${portBranch} from ${targetRef}`, colors.yellow);
    print(
      `[dry-run] cherry-pick ${missingOnTarget.length} commit(s): ${missingOnTarget.join(', ')}`,
      colors.yellow,
    );
    print(
      `[dry-run] MR: ${portBranch} -> ${targetBranch}; reviewers=${config.reviewerIds.join(',')}`,
      colors.yellow,
    );
    print(`[dry-run] worktree: ${plannedPath}`, colors.dim);
    return { ...result, commitsPorted: missingOnTarget, mrCreated: null, worktreePath: plannedPath };
  }

  const worktreePath = await ensurePortWorktree({
    workspace: config.workspace,
    remote: config.remote,
    targetBranch,
    portBranch,
    worktreePath: plannedPath,
  });

  const portStatus = await runGit(['status', '--porcelain'], worktreePath);
  const inProgress = await cherryPickInProgress(worktreePath);
  if (inProgress || hasUnmergedEntries(portStatus)) {
    fail(
      conflictInstructions({
        worktreePath,
        portBranch,
        sourceBranch,
        targetBranch,
        failedSha: 'the in-progress cherry-pick',
      }),
    );
  }
  if (portStatus) {
    fail(`Port worktree is dirty: ${worktreePath}. Commit those changes on ${portBranch}, then re-run.`);
  }

  const aheadRaw = await runGit(['rev-list', '--count', `${targetRef}..HEAD`], worktreePath);
  const ahead = Number.parseInt(aheadRaw, 10);
  const usePortAsIs = config.acceptPortAsIs && Number.isFinite(ahead) && ahead > 0;

  const commitsPorted = [];
  if (!usePortAsIs) {
    const recorded = await commitsRecordedOnPortBranch(config.workspace, targetRef, portBranch);
    const pending = (
      await commitsMissingFromRef(config.workspace, portBranch, missingOnTarget)
    ).filter((sha) => !recorded.has(sha.toLowerCase()));
    for (const sha of pending) {
      const picked = await runCommandCapture('git', ['cherry-pick', '-x', sha], {
        cwd: worktreePath,
        env: { GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' },
      });
      if (picked.code !== 0 || picked.signal) {
        const details = String(picked.stderr || picked.stdout || '');
        if (/now empty|empty commit/i.test(details)) {
          await runGit(['cherry-pick', '--skip'], worktreePath, {
            GIT_EDITOR: 'true',
            GIT_MERGE_AUTOEDIT: 'no',
          });
          continue;
        }
        const head = await runGit(['rev-parse', 'HEAD'], worktreePath).catch(() => '');
        await writePortRecord(config.rootWorkspace, portBranch, {
          sourceBranch,
          targetBranch,
          portBranch,
          worktreePath,
          status: 'conflict',
          failedSha: sha,
          portHeadAtConflict: head,
        });
        fail(
          `${conflictInstructions({
            worktreePath,
            portBranch,
            sourceBranch,
            targetBranch,
            failedSha: sha,
          })}${details.trim() ? `\n${details.trim()}` : ''}`,
        );
      }
      commitsPorted.push(sha);
    }
    const aheadAfter = Number.parseInt(
      await runGit(['rev-list', '--count', `${targetRef}..HEAD`], worktreePath),
      10,
    );
    if (!Number.isFinite(aheadAfter) || aheadAfter <= 0) {
      print(
        `Every commit was empty on ${targetBranch}. Skipping the ${portBranch} MR.`,
        colors.yellow,
      );
      return { ...result, skippedBecauseAlreadyOnTarget: true, worktreePath };
    }
  }

  const remotePort = await runGit(['ls-remote', '--heads', config.remote, portBranch], worktreePath);
  if (!remotePort.trim()) {
    await runGit(['push', '-u', config.remote, 'HEAD'], worktreePath);
  } else {
    await runGit(['push', config.remote, 'HEAD'], worktreePath);
  }

  const mr = await openPortMr(config, targetBranch, portBranch, worktreePath);
  await writePortRecord(config.rootWorkspace, portBranch, {
    sourceBranch,
    targetBranch,
    portBranch,
    worktreePath,
    status: 'opened',
    mrUrl: mr.mrUrl,
    mrIid: mr.mrIid,
  });

  const relativePortPath = path.relative(portRootPath(config.rootWorkspace), worktreePath);
  const underPortRoot =
    Boolean(relativePortPath) &&
    !relativePortPath.startsWith('..') &&
    !path.isAbsolute(relativePortPath);
  if (underPortRoot) {
    const removed = await runCommandCapture('git', ['worktree', 'remove', worktreePath], {
      cwd: config.workspace,
    });
    if (removed.code !== 0) {
      print(
        `Port worktree left in place (${worktreePath}). ${String(removed.stderr || '').trim()}`,
        colors.yellow,
      );
    }
  }

  return {
    ...result,
    commitsPorted,
    mrUrl: mr.mrUrl,
    mrIid: mr.mrIid,
    mrCreated: mr.mrCreated,
    worktreePath,
  };
}

export function assertPortableSourceBranch(sourceBranch, targets) {
  const source = String(sourceBranch || '').trim();
  if (!source || source === 'HEAD') {
    fail('Detached HEAD is not supported for porting.');
  }
  if (PROTECTED_BRANCHES.has(source) || targets.includes(source)) {
    fail(`Refusing to port protected branch '${source}'.`);
  }
  const portTarget = targets.find((target) => source.endsWith(portBranchSuffix(target)));
  if (portTarget) {
    fail(
      `Branch '${source}' is already a ${portTarget} port branch. Run the port from the original ticket branch.`,
    );
  }
}

/**
 * config.targets must already exclude the base branch: a ticket branch cut from a
 * target is delivered by a direct MR, not a port.
 */
export async function runPort(config) {
  const sourceBranch = String(config.sourceBranch || '').trim();
  const targets = uniqueNonEmpty(config.targets || []);
  assertPortableSourceBranch(sourceBranch, targets);
  if (!config.reviewerIds?.length) {
    fail('GITLAB_REVIEWER_IDS (or GITLAB_ACCEPTANCE_REVIEWER_IDS) is required to assign reviewers on the port MRs.');
  }
  if (!config.dryRun && !config.gitlabToken) {
    fail('GITLAB_TOKEN is required to open the port MRs.');
  }

  await fetchBranches(config.workspace, config.remote, [config.baseBranch, ...targets]);
  const sourceCommits = await listSourceCommits(config.workspace, config.remote, config.baseBranch);

  const ticket = config.pageId
    ? { pageId: config.pageId }
    : await resolveTicketContext({
        workspace: config.workspace,
        rootWorkspace: config.rootWorkspace,
        branch: sourceBranch,
        worktreePath: config.workspace,
      });
  const pageId = String(config.pageId || ticket?.pageId || '').trim();

  const ports = [];
  for (const targetBranch of targets) {
    try {
      ports.push(await portToTarget(config, { sourceBranch, sourceCommits, targetBranch }));
    } catch (error) {
      const opened = ports
        .filter((port) => port.mrUrl)
        .map((port) => `${port.targetBranch} MR is open (${port.mrUrl}).`)
        .join(' ');
      fail(`${error?.message || error}${opened ? `\n${opened}` : ''}`);
    }
  }

  if (config.dryRun && config.setStatus) {
    print(`[dry-run] Notion status: ${config.setStatus} (page ${pageId || 'unresolved'})`, colors.yellow);
  }
  let statusResult = { updated: null };
  try {
    if (config.setStatus) statusResult = await updateNotionStatus({ ...config, pageId });
  } catch (error) {
    const opened = ports
      .filter((port) => port.mrUrl)
      .map((port) => `${port.targetBranch} MR is open (${port.mrUrl}).`)
      .join(' ');
    fail(`${error?.message || error}${opened ? ` ${opened}` : ''}`);
  }

  return {
    sourceBranch,
    baseBranch: config.baseBranch,
    ports,
    reviewerIds: config.reviewerIds,
    pageId: pageId || null,
    statusUpdated: statusResult.updated,
    statusValue: config.setStatus || null,
    dryRun: Boolean(config.dryRun),
  };
}

function printUsage() {
  print('');
  print('notion port', colors.cyan);
  print('');
  print('Ports the current ticket branch onto <branch>-<target> for every port target');
  print('(except the branch it was cut from) and opens an MR into each target.');
  print('');
  print('Usage:');
  print('  notion-auto port');
  print('  notion-auto done   (opens the acceptance MR and runs this port)');
  print('');
  print('Options:');
  print('  --workspace <path>');
  print(`  --remote <name> (default ${DEFAULT_GIT_REMOTE})`);
  print(`  --base-branch <name> (preferred base; default NOTION_AGENT_GIT_BASE_BRANCH or ${DEFAULT_BASE_BRANCH})`);
  print(`  --port-targets "<branch,branch>" (default GITLAB_PORT_TARGETS or ${DEFAULT_PORT_TARGETS.join(',')})`);
  print('  --acceptance-reviewer-ids "<id,id,...>" (reviewers on every port MR; default GITLAB_REVIEWER_IDS)');
  print('  --set-status "<value>" (default NOTION_DEPLOYING_STATUS; empty leaves the status alone)');
  print('  --page-id <notion-page-id>');
  print(`  --status-property "<name>" (default ${DEFAULT_STATUS_PROPERTY})`);
  print('  --accept-port-as-is true|false');
  print('  --mr-title "<title>"');
  print('  --mr-description "<text>"');
  print('  --mr-description-file <path> (Markdown file; avoids shell quoting)');
  print('  --dry-run true|false');
  print('  --json true|false');
  print('');
}

export async function portConfigFromArgs(argv = process.argv) {
  const args = parseArgs(argv);
  const workspace = resolveWorkspaceFromArgv(
    argv,
    process.env.NOTION_TOOLKIT_WORKSPACE || process.env.NOTION_WORKSPACE || '',
  );
  const rootWorkspace = await resolveRootWorkspace(workspace);
  const loadedEnv = await loadEnvValues(args, workspace, rootWorkspace);
  const sourceBranch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], workspace);
  return {
    args,
    workspace,
    rootWorkspace,
    envSource: loadedEnv.source,
    sourceBranch,
    remote: getOptionalArg(
      args,
      'remote',
      process.env.GITLAB_REMOTE ||
        loadedEnv.values.GITLAB_REMOTE ||
        process.env.NOTION_AGENT_GIT_REMOTE ||
        loadedEnv.values.NOTION_AGENT_GIT_REMOTE ||
        DEFAULT_GIT_REMOTE,
    ),
    preferredBaseBranch: getOptionalArg(
      args,
      'base-branch',
      process.env.NOTION_AGENT_GIT_BASE_BRANCH ||
        loadedEnv.values.NOTION_AGENT_GIT_BASE_BRANCH ||
        DEFAULT_BASE_BRANCH,
    ),
    allTargets: parsePortTargets(
      getOptionalArg(
        args,
        'port-targets',
        process.env.GITLAB_PORT_TARGETS || loadedEnv.values.GITLAB_PORT_TARGETS || '',
      ),
    ),
    reviewerIds: parseReviewerIds(
      getOptionalArg(
        args,
        'acceptance-reviewer-ids',
        process.env.GITLAB_ACCEPTANCE_REVIEWER_IDS ||
          loadedEnv.values.GITLAB_ACCEPTANCE_REVIEWER_IDS ||
          process.env.GITLAB_REVIEWER_IDS ||
          loadedEnv.values.GITLAB_REVIEWER_IDS ||
          '',
      ),
    ),
    setStatus: getOptionalArg(
      args,
      'set-status',
      process.env.NOTION_DEPLOYING_STATUS ||
        loadedEnv.values.NOTION_DEPLOYING_STATUS ||
        DEFAULT_STATUS,
    ),
    pageId: getOptionalArg(args, 'page-id'),
    statusPropertyName: getOptionalArg(
      args,
      'status-property',
      process.env.NOTION_STATUS_PROPERTY ||
        loadedEnv.values.NOTION_STATUS_PROPERTY ||
        DEFAULT_STATUS_PROPERTY,
    ),
    acceptPortAsIs: parseBoolean(getOptionalArg(args, 'accept-port-as-is', 'false'), false),
    mrTitle: getOptionalArg(args, 'mr-title'),
    mrDescription: await resolveMrDescriptionArg(
      getOptionalArg(args, 'mr-description'),
      getOptionalArg(args, 'mr-description-file'),
      workspace,
    ),
    gitlabToken: String(process.env.GITLAB_TOKEN || loadedEnv.values.GITLAB_TOKEN || '').trim(),
    gitlabProjectId: String(
      process.env.GITLAB_PROJECT_ID || loadedEnv.values.GITLAB_PROJECT_ID || '',
    ).trim(),
    gitlabApiUrl: String(process.env.GITLAB_API_URL || loadedEnv.values.GITLAB_API_URL || '').trim(),
    notionToken: String(process.env.NOTION_API_TOKEN || loadedEnv.values.NOTION_API_TOKEN || '').trim(),
    notionApiUrl: String(
      process.env.NOTION_API_URL || loadedEnv.values.NOTION_API_URL || DEFAULT_NOTION_API_URL,
    )
      .trim()
      .replace(/\/$/, ''),
    notionApiVersion: String(
      process.env.NOTION_API_VERSION ||
        loadedEnv.values.NOTION_API_VERSION ||
        DEFAULT_NOTION_API_VERSION,
    ).trim(),
    dryRun: parseBoolean(getOptionalArg(args, 'dry-run', 'false'), false),
    json: parseBoolean(getOptionalArg(args, 'json', 'false'), false),
  };
}

async function main(argv = process.argv) {
  const args = parseArgs(argv);
  if (args.help || args.h || args._[0] === 'help') {
    printUsage();
    return 0;
  }
  const config = await portConfigFromArgs(argv);
  if (normalize(config.setStatus) === 'none') config.setStatus = '';
  try {
    process.chdir(config.workspace);
  } catch {
    fail(`Workspace path is not accessible: ${config.workspace}`);
  }
  await runGit(['rev-parse', '--is-inside-work-tree'], config.workspace);
  await fetchBranches(config.workspace, config.remote, [
    config.preferredBaseBranch,
    ...config.allTargets,
  ]);
  const baseBranch = await detectBaseBranch({
    workspace: config.workspace,
    remote: config.remote,
    candidates: [config.preferredBaseBranch, ...config.allTargets],
  });
  const targets = config.allTargets.filter((target) => target !== baseBranch);
  if (targets.length === 0) {
    fail(`'${config.sourceBranch}' was cut from ${baseBranch}; no other port targets are configured.`);
  }
  const result = await runPort({ ...config, baseBranch, targets });
  if (config.json) {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (config.envSource) print(`env source: ${config.envSource}`, colors.dim);
  print(`source: ${result.sourceBranch} (cut from ${result.baseBranch})`, colors.green);
  printPortSummary(result);
  return 0;
}

export function printPortSummary(result) {
  for (const port of result.ports) {
    if (port.skippedBecauseAlreadyOnTarget) {
      print(`${port.targetBranch} MR: skipped (changes already on ${port.targetBranch})`, colors.yellow);
    } else if (result.dryRun) {
      print(`${port.targetBranch} port branch: ${port.portBranch}`, colors.yellow);
    } else {
      print(`${port.targetBranch} port branch: ${port.portBranch}`, colors.green);
      print(
        `${port.targetBranch} MR: ${port.mrUrl || 'created but URL missing'}`,
        port.mrUrl ? colors.green : colors.yellow,
      );
    }
  }
  if (!result.dryRun) {
    if (result.ports.some((port) => !port.skippedBecauseAlreadyOnTarget)) {
      print(`Port reviewers: ${result.reviewerIds.join(', ')}`, colors.green);
    }
    if (!result.statusValue) return;
    print(
      result.statusUpdated
        ? `Notion status: ${result.statusValue}`
        : `Notion status: ${result.statusValue} (unchanged)`,
      result.statusUpdated ? colors.green : colors.dim,
    );
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((error) => {
    print(`Error: ${error?.message || String(error)}`, colors.red);
    process.exit(1);
  });
}
