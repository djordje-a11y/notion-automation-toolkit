#!/usr/bin/env node
/**
 * notion done
 *
 * End-of-task helper:
 * - verifies git state
 * - pushes current branch (git push -u origin HEAD when branch has no remote)
 * - checks the branch was cut from the target branch (GITLAB_TARGET_BRANCH)
 * - opens GitLab MR toward the target branch, creator as assignee, GITLAB_REVIEWER_IDS
 *   as reviewers; GITLAB_MR_AUTHOR_ID pins who may create it (the token's user is the author)
 * - title/description come from the meetric-mr-create skill (--mr-title, --mr-description-file)
 * - sets the Notion ticket status (NOTION_DEPLOYING_STATUS)
 * - registers the MR with `notion-auto mr-watch` when GITLAB_MR_WATCH=true
 * - with --port: ports the commits to every GITLAB_PORT_TARGETS branch instead; a
 *   branch cut from one of those targets gets a direct MR there, the rest are ported
 */

import process from 'process';
import path from 'path';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import { resolveMrDescriptionArg, resolveTicketContext } from './notion-mr-description.js';
import { registerWatchedMr } from './notion-mr-watch.js';
import {
  DEFAULT_BASE_BRANCH,
  assertPortableSourceBranch,
  detectBaseBranch,
  fetchBranches,
  parsePortTargets,
  parseReviewerIds,
  printPortSummary,
  runPort,
  updateNotionStatus,
} from './notion-port.js';

const DEFAULT_GIT_REMOTE = 'origin';
const DEFAULT_TARGET_BRANCH = 'acceptance';
const DEFAULT_GITLAB_API_URL = 'https://gitlab.com/api/v4';
const DEFAULT_AUTO_MERGE = false;
const DEFAULT_LOCAL_ENV_FILES = ['.notion.local', '.env.local', 'scripts/.notion.local'];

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
      const key = token.slice(2, eqIndex);
      const value = token.slice(eqIndex + 1);
      args[key] = value;
      continue;
    }

    const key = token.slice(2);
    const next = argv[i + 1];
    const isFlag = !next || next.startsWith('--');
    if (isFlag) {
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
  const envCandidate = String(envWorkspace || '').trim();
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
  const selected = cliCandidate || envCandidate;
  if (!selected) return process.cwd();
  return path.isAbsolute(selected) ? selected : path.resolve(process.cwd(), selected);
}

async function resolveRootWorkspaceFromGitOrCwd(cwd = process.cwd()) {
  const result = await runCommandCapture('git', ['rev-parse', '--git-common-dir'], {
    cwd,
    env: process.env,
  }).catch(() => null);
  if (!result || result.code !== 0) return cwd;
  const commonDirRaw = String(result.stdout || '').trim();
  if (!commonDirRaw) return cwd;
  const commonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(cwd, commonDirRaw);
  return path.resolve(commonDir, '..');
}

function resolveEnvFileCandidate(baseDir, rawPath) {
  const normalizedPath = String(rawPath || '').trim();
  if (!normalizedPath) return '';
  if (path.isAbsolute(normalizedPath)) return normalizedPath;
  return path.resolve(baseDir, normalizedPath);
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
    const value = normalizedLine.slice(eqIndex + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    entries[key] = stripOptionalQuotes(value);
  }
  return entries;
}

async function loadLocalEnvValues(args, workspace, rootWorkspace) {
  const explicit = resolveEnvFileCandidate(workspace, getOptionalArg(args, 'env-file'));
  const fromEnv = resolveEnvFileCandidate(workspace, process.env.NOTION_ENV_FILE || '');
  const workspaceDefaults = DEFAULT_LOCAL_ENV_FILES.map((candidate) =>
    resolveEnvFileCandidate(workspace, candidate),
  );
  const rootDefaults = DEFAULT_LOCAL_ENV_FILES.map((candidate) =>
    resolveEnvFileCandidate(rootWorkspace, candidate),
  );
  const fromHome = resolveEnvFileCandidate(
    workspace,
    process.env.HOME ? path.join(process.env.HOME, '.config', 'meetric', 'notion.env') : '',
  );
  const candidates = uniqueNonEmpty([explicit, fromEnv, ...workspaceDefaults, ...rootDefaults, fromHome]);

  const keys = [
    'GITLAB_TOKEN',
    'GITLAB_PROJECT_ID',
    'GITLAB_API_URL',
    'GITLAB_TARGET_BRANCH',
    'GITLAB_REMOTE',
    'GITLAB_AUTO_MERGE',
    'GITLAB_PORT',
    'GITLAB_PORT_ACCEPTANCE',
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
    'GITLAB_MR_AUTHOR_ID',
    'GITLAB_MR_WATCH',
  ];
  const values = {};
  let source = '';

  for (const candidate of candidates) {
    let fileContent = '';
    try {
      fileContent = await fs.readFile(candidate, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseEnvText(fileContent);
    if (!source && keys.some((key) => String(parsed[key] || '').trim())) source = candidate;
    for (const key of keys) {
      if (values[key]) continue;
      const nextValue = String(parsed[key] || '').trim();
      if (!nextValue) continue;
      values[key] = nextValue;
    }
  }

  return { values, source };
}

async function runCommandCapture(binary, args, options = {}) {
  const cwd = String(options.cwd || process.cwd());
  const env = options.env || process.env;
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

async function runGit(args, cwd) {
  const result = await runCommandCapture('git', args, { cwd, env: process.env });
  if (result.signal) {
    fail(`git ${args.join(' ')} terminated by signal ${result.signal}`);
  }
  if (result.code !== 0) {
    const details = String(result.stderr || result.stdout || '').trim();
    fail(`git ${args.join(' ')} failed: ${details || `exit code ${result.code}`}`);
  }
  return String(result.stdout || '').trim();
}

function parseGitlabProjectPathFromRemote(remoteUrlRaw) {
  const remoteUrl = String(remoteUrlRaw || '').trim();
  if (!remoteUrl) return '';
  // ssh: git@gitlab.com:group/subgroup/project.git
  const sshMatch = remoteUrl.match(/^[^@]+@([^:]+):(.+)$/);
  if (sshMatch) {
    return String(sshMatch[2] || '').replace(/\.git$/i, '').trim();
  }
  // https: https://gitlab.com/group/subgroup/project.git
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

async function assertMrAuthor(config) {
  const me = await gitlabRequest(config, '/user');
  if (config.mrAuthorId && Number(me?.id) !== config.mrAuthorId) {
    fail(
      `GITLAB_TOKEN belongs to ${me?.username || 'another user'}, but GITLAB_MR_AUTHOR_ID is ${config.mrAuthorId}. ` +
        'GitLab makes the token owner the MR author; use the author\'s token.',
    );
  }
  return me;
}

const AUTO_MERGE_MAX_RETRIES = 4;
const AUTO_MERGE_RETRY_DELAY_MS = 10_000;

async function enableGitlabAutoMerge(config, projectRef, mrIid, currentHeadSha = '') {
  if (!mrIid) fail('Cannot enable auto-merge: merge request IID is missing.');
  const body = {
    auto_merge: true,
    merge_when_pipeline_succeeds: true,
  };
  const headSha = String(currentHeadSha || '').trim();
  if (headSha) body.sha = headSha;

  let lastError = null;
  for (let attempt = 1; attempt <= AUTO_MERGE_MAX_RETRIES; attempt++) {
    try {
      return await gitlabRequest(config, `/projects/${projectRef}/merge_requests/${mrIid}/merge`, {
        method: 'PUT',
        body,
      });
    } catch (error) {
      lastError = error;
      const msg = String(error?.message || '').toLowerCase();
      const retryable = msg.includes('cannot be merged') || msg.includes('405');
      if (!retryable || attempt === AUTO_MERGE_MAX_RETRIES) break;
      print(
        `Auto-merge attempt ${attempt}/${AUTO_MERGE_MAX_RETRIES} failed (pipeline not ready), retrying in ${AUTO_MERGE_RETRY_DELAY_MS / 1000}s...`,
        colors.dim,
      );
      await new Promise((resolve) => setTimeout(resolve, AUTO_MERGE_RETRY_DELAY_MS));
    }
  }
  throw lastError;
}

function printUsage() {
  print('');
  print('notion done', colors.cyan);
  print('');
  print('Usage:');
  print('  notion-auto done');
  print('  notion-auto done [--workspace /path/to/repo]');
  print('');
  print('Options:');
  print('  --workspace <path>');
  print(`  --remote <name> (default ${DEFAULT_GIT_REMOTE})`);
  print(`  --target-branch <name> (default ${DEFAULT_TARGET_BRANCH}; ignored with --port)`);
  print('  --reviewer-ids "<id,id,...>" (reviewers on the MR to the target branch)');
  print('  --port true|false (alias: --port-acceptance)');
  print(`  --base-branch <name> (preferred base; default ${DEFAULT_BASE_BRANCH})`);
  print('  --port-targets "<branch,branch>" (default acceptance,dev)');
  print('  --acceptance-reviewer-ids "<id,id,...>" (reviewers on every port MR)');
  print('  --accept-port-as-is true|false');
  print('  --set-status "<value>" (default "Pending Deployment Accept"; "none" skips the status change)');
  print('  --page-id <notion-page-id>');
  print('  --status-property "<name>" (default Status)');
  print('  --env-file <path>');
  print('  --mr-title "<title>" (required for a new MR; write it with the meetric-mr-create skill)');
  print('  --mr-description "<text>"');
  print('  --mr-description-file <path> (required for a new MR unless --mr-description; Markdown file)');
  print('  --watch true|false (default GITLAB_MR_WATCH; hand the MR to notion-auto mr-watch)');
  print(`  --auto-merge true|false (default ${DEFAULT_AUTO_MERGE ? 'true' : 'false'})`);
  print('  --push-only true|false');
  print('  --dry-run true|false');
  print('  --json true|false');
  print('');
  print('Env:');
  print('  GITLAB_TOKEN (required unless --push-only=true or --dry-run=true)');
  print(`  GITLAB_TARGET_BRANCH (optional; default ${DEFAULT_TARGET_BRANCH})`);
  print('  GITLAB_REVIEWER_IDS (required unless --push-only; fallback GITLAB_ACCEPTANCE_REVIEWER_IDS)');
  print(`  GITLAB_REMOTE (optional; default ${DEFAULT_GIT_REMOTE})`);
  print(`  GITLAB_AUTO_MERGE (optional; default ${DEFAULT_AUTO_MERGE ? 'true' : 'false'}; dev MR only)`);
  print('  GITLAB_PORT (optional; default false)');
  print('  GITLAB_PORT_TARGETS (optional; default acceptance,dev)');
  print(`  NOTION_AGENT_GIT_BASE_BRANCH (optional; preferred base, default ${DEFAULT_BASE_BRANCH})`);
  print('  GITLAB_ACCEPTANCE_REVIEWER_IDS (required when porting; reviewers on every port MR)');
  print('  NOTION_DEPLOYING_STATUS (optional; default "Pending Deployment Accept")');
  print('  GITLAB_MR_AUTHOR_ID (optional; refuse to open the MR when the token belongs to someone else)');
  print('  GITLAB_MR_WATCH (optional; default false)');
  print('  GITLAB_PROJECT_ID (optional; fallback uses remote URL path)');
  print('  GITLAB_API_URL (optional; fallback inferred from remote, then gitlab.com)');
  print('');
}

async function main(argv = process.argv) {
  const args = parseArgs(argv);
  if (args.help || args.h || args._[0] === 'help') {
    printUsage();
    return 0;
  }

  const workspace = resolveWorkspaceFromArgv(
    argv,
    process.env.NOTION_TOOLKIT_WORKSPACE || process.env.NOTION_WORKSPACE || '',
  );
  try {
    process.chdir(workspace);
  } catch {
    fail(`Workspace path is not accessible: ${workspace}`);
  }
  const rootWorkspace = await resolveRootWorkspaceFromGitOrCwd(process.cwd());
  const loadedEnv = await loadLocalEnvValues(args, process.cwd(), rootWorkspace);

  const config = {
    workspace: process.cwd(),
    rootWorkspace,
    envSource: loadedEnv.source,
    remote: getOptionalArg(
      args,
      'remote',
      process.env.GITLAB_REMOTE ||
        loadedEnv.values.GITLAB_REMOTE ||
        process.env.NOTION_AGENT_GIT_REMOTE ||
        loadedEnv.values.NOTION_AGENT_GIT_REMOTE ||
        DEFAULT_GIT_REMOTE,
    ),
    targetBranch: getOptionalArg(
      args,
      'target-branch',
      process.env.GITLAB_TARGET_BRANCH ||
        loadedEnv.values.GITLAB_TARGET_BRANCH ||
        DEFAULT_TARGET_BRANCH,
    ),
    mrTitle: getOptionalArg(args, 'mr-title'),
    mrDescription: await resolveMrDescriptionArg(
      getOptionalArg(args, 'mr-description'),
      getOptionalArg(args, 'mr-description-file'),
    ),
    port: parseBoolean(
      getOptionalArg(
        args,
        'port',
        getOptionalArg(
          args,
          'port-acceptance',
          process.env.GITLAB_PORT ||
            loadedEnv.values.GITLAB_PORT ||
            process.env.GITLAB_PORT_ACCEPTANCE ||
            loadedEnv.values.GITLAB_PORT_ACCEPTANCE ||
            'false',
        ),
      ),
      false,
    ),
    preferredBaseBranch: getOptionalArg(
      args,
      'base-branch',
      process.env.NOTION_AGENT_GIT_BASE_BRANCH ||
        loadedEnv.values.NOTION_AGENT_GIT_BASE_BRANCH ||
        DEFAULT_BASE_BRANCH,
    ),
    portTargets: parsePortTargets(
      getOptionalArg(
        args,
        'port-targets',
        process.env.GITLAB_PORT_TARGETS || loadedEnv.values.GITLAB_PORT_TARGETS || '',
      ),
    ),
    acceptanceReviewerIds: parseReviewerIds(
      getOptionalArg(
        args,
        'acceptance-reviewer-ids',
        process.env.GITLAB_ACCEPTANCE_REVIEWER_IDS ||
          loadedEnv.values.GITLAB_ACCEPTANCE_REVIEWER_IDS ||
          '',
      ),
    ),
    acceptPortAsIs: parseBoolean(getOptionalArg(args, 'accept-port-as-is', 'false'), false),
    setStatus: getOptionalArg(
      args,
      'set-status',
      process.env.NOTION_DEPLOYING_STATUS || loadedEnv.values.NOTION_DEPLOYING_STATUS || 'Pending Deployment Accept',
    ),
    reviewerIds: parseReviewerIds(
      getOptionalArg(
        args,
        'reviewer-ids',
        process.env.GITLAB_REVIEWER_IDS ||
          loadedEnv.values.GITLAB_REVIEWER_IDS ||
          process.env.GITLAB_ACCEPTANCE_REVIEWER_IDS ||
          loadedEnv.values.GITLAB_ACCEPTANCE_REVIEWER_IDS ||
          '',
      ),
    ),
    pageId: getOptionalArg(args, 'page-id'),
    statusPropertyName: getOptionalArg(
      args,
      'status-property',
      process.env.NOTION_STATUS_PROPERTY || loadedEnv.values.NOTION_STATUS_PROPERTY || 'Status',
    ),
    notionToken: String(process.env.NOTION_API_TOKEN || loadedEnv.values.NOTION_API_TOKEN || '').trim(),
    notionApiUrl: String(
      process.env.NOTION_API_URL || loadedEnv.values.NOTION_API_URL || 'https://api.notion.com/v1',
    )
      .trim()
      .replace(/\/$/, ''),
    notionApiVersion: String(
      process.env.NOTION_API_VERSION || loadedEnv.values.NOTION_API_VERSION || '2022-06-28',
    ).trim(),
    autoMerge: parseBoolean(
      getOptionalArg(
        args,
        'auto-merge',
        process.env.GITLAB_AUTO_MERGE ||
          loadedEnv.values.GITLAB_AUTO_MERGE ||
          String(DEFAULT_AUTO_MERGE),
      ),
      DEFAULT_AUTO_MERGE,
    ),
    mrAuthorId: Number(process.env.GITLAB_MR_AUTHOR_ID || loadedEnv.values.GITLAB_MR_AUTHOR_ID || 0) || 0,
    watch: parseBoolean(
      getOptionalArg(args, 'watch', process.env.GITLAB_MR_WATCH || loadedEnv.values.GITLAB_MR_WATCH || 'false'),
      false,
    ),
    pushOnly: parseBoolean(getOptionalArg(args, 'push-only', 'false'), false),
    dryRun: parseBoolean(getOptionalArg(args, 'dry-run', 'false'), false),
    json: parseBoolean(getOptionalArg(args, 'json', 'false'), false),
    gitlabToken: String(process.env.GITLAB_TOKEN || loadedEnv.values.GITLAB_TOKEN || '').trim(),
    gitlabProjectId: String(
      process.env.GITLAB_PROJECT_ID || loadedEnv.values.GITLAB_PROJECT_ID || '',
    ).trim(),
    gitlabApiUrl: String(process.env.GITLAB_API_URL || loadedEnv.values.GITLAB_API_URL || '').trim(),
  };

  if (normalize(config.setStatus) === 'none') config.setStatus = '';

  await runGit(['rev-parse', '--is-inside-work-tree'], config.workspace);
  const currentBranch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], config.workspace);
  if (!currentBranch || currentBranch === 'HEAD') {
    fail('Detached HEAD is not supported for notion-auto done.');
  }

  const status = await runGit(['status', '--porcelain'], config.workspace);
  if (status) {
    fail('Working tree is not clean. Commit/stash changes before running notion-auto done.');
  }

  let baseBranch = '';
  let portTargets = [];
  let openDirectMr = true;
  if (config.port) {
    if (config.pushOnly) {
      fail('Cannot combine --push-only with --port.');
    }
    assertPortableSourceBranch(currentBranch, config.portTargets);
    if (config.acceptanceReviewerIds.length === 0) {
      fail(
        'GITLAB_ACCEPTANCE_REVIEWER_IDS is required when --port is set. Use the GitLab user IDs for the reviewers.',
      );
    }
    if (!config.dryRun && !config.notionToken) {
      fail('NOTION_API_TOKEN is required to set the ticket status after the port MRs are opened.');
    }
    await fetchBranches(config.workspace, config.remote, [
      config.preferredBaseBranch,
      ...config.portTargets,
    ]);
    baseBranch = await detectBaseBranch({
      workspace: config.workspace,
      remote: config.remote,
      candidates: [config.preferredBaseBranch, ...config.portTargets],
    });
    openDirectMr = config.portTargets.includes(baseBranch);
    if (openDirectMr) config.targetBranch = baseBranch;
    portTargets = config.portTargets.filter((target) => target !== baseBranch);
    if (!config.dryRun && !config.pageId) {
      const ticket = await resolveTicketContext({
        workspace: config.workspace,
        rootWorkspace: config.rootWorkspace,
        branch: currentBranch,
        worktreePath: config.workspace,
      });
      config.pageId = String(ticket?.pageId || '').trim();
      if (!config.pageId) {
        fail(
          'Could not resolve the Notion page id for this branch. Re-run with --page-id <notion-page-id>.',
        );
      }
    }
  } else if (!config.pushOnly) {
    if (config.reviewerIds.length === 0) {
      fail(
        'GITLAB_REVIEWER_IDS is required to assign reviewers on the MR. Use the GitLab user IDs for the reviewers.',
      );
    }
    // Ticket branches are cut from the target; a branch cut from another long-lived
    // branch would drag its history into the MR.
    const baseCandidates = [...new Set([config.targetBranch, 'dev', 'main', 'acceptance'])];
    try {
      await fetchBranches(config.workspace, config.remote, baseCandidates);
    } catch {
      await fetchBranches(config.workspace, config.remote, [config.targetBranch]);
    }
    baseBranch = await detectBaseBranch({
      workspace: config.workspace,
      remote: config.remote,
      candidates: baseCandidates,
    });
    if (baseBranch !== config.targetBranch) {
      fail(
        `Branch '${currentBranch}' was cut from ${baseBranch}, not ${config.targetBranch}. ` +
          `Ticket branches must be cut from the latest ${config.targetBranch}. ` +
          `Cut a new branch from ${config.remote}/${config.targetBranch} and cherry-pick the ticket commits onto it.`,
      );
    }
    if (config.setStatus && !config.dryRun) {
      if (!config.notionToken) {
        fail('NOTION_API_TOKEN is required to set the ticket status after the MR is opened (or pass --set-status none).');
      }
      if (!config.pageId) {
        const ticket = await resolveTicketContext({
          workspace: config.workspace,
          rootWorkspace: config.rootWorkspace,
          branch: currentBranch,
          worktreePath: config.workspace,
        });
        config.pageId = String(ticket?.pageId || '').trim();
        if (!config.pageId) {
          fail(
            'Could not resolve the Notion page id for this branch. Re-run with --page-id <notion-page-id> (or --set-status none).',
          );
        }
      }
    }
  }

  const remoteUrl = await runGit(['remote', 'get-url', config.remote], config.workspace);
  const gitlabApiUrlInferred = inferGitlabApiUrl(remoteUrl);
  config.gitlabApiUrl = config.gitlabApiUrl || gitlabApiUrlInferred;
  if (!config.pushOnly && config.gitlabToken) await assertMrAuthor(config);

  const remoteBranchExistsOutput = await runGit(
    ['ls-remote', '--heads', config.remote, currentBranch],
    config.workspace,
  );
  const remoteBranchExists = Boolean(remoteBranchExistsOutput.trim());
  let aheadCount = 0;
  if (remoteBranchExists) {
    const aheadRaw = await runGit(
      ['rev-list', '--count', `${config.remote}/${currentBranch}..HEAD`],
      config.workspace,
    );
    aheadCount = Number.parseInt(String(aheadRaw || '').trim(), 10);
    if (!Number.isFinite(aheadCount)) aheadCount = 0;
  }

  const willPush = openDirectMr && (!remoteBranchExists || aheadCount > 0);
  const pushCommand = !openDirectMr
    ? `(skip push: cut from ${baseBranch}; delivered through port MRs)`
    : !remoteBranchExists
      ? `git push -u ${config.remote} HEAD`
      : aheadCount > 0
        ? `git push ${config.remote} HEAD`
        : '(skip push: remote branch up to date)';

  let mrUrl = '';
  let mrCreated = false;
  let mrIid = null;
  let autoMergeEnabled = null;
  let autoMergeMessage = '';

  if (config.dryRun) {
    print(`[dry-run] workspace: ${config.workspace}`, colors.dim);
    if (config.envSource) print(`[dry-run] env source: ${config.envSource}`, colors.dim);
    print(`[dry-run] branch: ${currentBranch}`, colors.dim);
    print(`[dry-run] push: ${pushCommand}`, colors.yellow);
  } else if (willPush) {
    if (!remoteBranchExists) {
      await runGit(['push', '-u', config.remote, 'HEAD'], config.workspace);
    } else {
      await runGit(['push', config.remote, 'HEAD'], config.workspace);
    }
  }

  if (!config.pushOnly && openDirectMr) {
    if (!config.gitlabToken && !config.dryRun) {
      fail('GITLAB_TOKEN is required to create merge requests (or use --push-only true).');
    }

    const projectRef =
      config.gitlabProjectId ||
      encodeURIComponent(parseGitlabProjectPathFromRemote(remoteUrl) || '');
    if (!projectRef) {
      fail(
        'Could not infer GitLab project from remote URL. Set GITLAB_PROJECT_ID (numeric id or URL-encoded path).',
      );
    }

    const title = config.mrTitle;
    const description = config.mrDescription;
    const missingMrCopy = !title || !description;
    const mrCopyHint =
      'A new MR needs the title and description written with the meetric-mr-create skill: ' +
      'pass --mr-title "<title>" --mr-description-file .notion/mr-description.md.';

    if (config.dryRun) {
      print(
        `[dry-run] MR create: source=${currentBranch} target=${config.targetBranch} title="${title}"`,
        colors.yellow,
      );
      if (!config.port) {
        print(
          `[dry-run] MR assignee=creator; reviewers=${config.reviewerIds.join(',')}`,
          colors.yellow,
        );
      }
      if (missingMrCopy) print(`[dry-run] ${mrCopyHint}`, colors.yellow);
      if (config.autoMerge) {
        print('[dry-run] MR auto-merge: enable when pipeline succeeds', colors.yellow);
      } else {
        print('[dry-run] MR auto-merge: off', colors.dim);
      }
    } else {
      const existing = await gitlabRequest(
        config,
        `/projects/${projectRef}/merge_requests?state=opened&source_branch=${encodeURIComponent(
          currentBranch,
        )}&target_branch=${encodeURIComponent(config.targetBranch)}`,
        { method: 'GET' },
      );
      const existingList = Array.isArray(existing) ? existing : [];
      if (existingList.length > 0) {
        mrUrl = String(existingList[0]?.web_url || '').trim();
        mrIid = Number(existingList[0]?.iid || 0) || null;
        const authorId = Number(existingList[0]?.author?.id || 0);
        const updateBody = {
          ...(authorId ? { assignee_ids: [authorId] } : {}),
          ...(!config.port ? { reviewer_ids: config.reviewerIds } : {}),
        };
        if (mrIid && Object.keys(updateBody).length > 0) {
          await gitlabRequest(config, `/projects/${projectRef}/merge_requests/${mrIid}`, {
            method: 'PUT',
            body: updateBody,
          });
        }
      } else {
        if (missingMrCopy) fail(`Branch pushed, no MR opened. ${mrCopyHint}`);
        const creatorId = await resolveGitlabCurrentUserId(config);
        const created = await gitlabRequest(config, `/projects/${projectRef}/merge_requests`, {
          method: 'POST',
          body: {
            source_branch: currentBranch,
            target_branch: config.targetBranch,
            title,
            description,
            assignee_ids: [creatorId],
            ...(!config.port ? { reviewer_ids: config.reviewerIds } : {}),
            remove_source_branch: false,
          },
        });
        mrUrl = String(created?.web_url || '').trim();
        mrIid = Number(created?.iid || 0) || null;
        mrCreated = true;
      }

      if (config.autoMerge && mrIid) {
        try {
          const mergeResult = await enableGitlabAutoMerge(
            config,
            projectRef,
            mrIid,
            await runGit(['rev-parse', 'HEAD'], config.workspace),
          );
          autoMergeEnabled = true;
          const detailedMessage = String(mergeResult?.message || '').trim();
          autoMergeMessage = detailedMessage || 'enabled';
        } catch (error) {
          autoMergeEnabled = false;
          autoMergeMessage = String(error?.message || error || 'unknown auto-merge error');
        }
      } else if (config.autoMerge && !mrIid) {
        autoMergeEnabled = false;
        autoMergeMessage = 'MR IID missing from GitLab response';
      } else if (!config.autoMerge) {
        autoMergeEnabled = false;
        autoMergeMessage = 'disabled by config';
      }
    }
  }

  let watchEntry = null;
  if (config.watch && !config.dryRun && !config.pushOnly && openDirectMr && mrIid) {
    if (!config.pageId) {
      const ticket = await resolveTicketContext({
        workspace: config.workspace,
        rootWorkspace: config.rootWorkspace,
        branch: currentBranch,
        worktreePath: config.workspace,
      });
      config.pageId = String(ticket?.pageId || '').trim();
    }
    watchEntry = await registerWatchedMr(config.rootWorkspace, {
      iid: mrIid,
      url: mrUrl,
      branch: currentBranch,
      targetBranch: config.targetBranch,
      pageId: config.pageId,
      worktreePath: config.workspace,
    });
  }

  let portResult = null;
  if (config.port) {
    if (!config.dryRun && mrUrl) {
      print(`${config.targetBranch} MR: ${mrUrl}`, colors.green);
    }
    try {
      portResult = await runPort({
        workspace: config.workspace,
        rootWorkspace: config.rootWorkspace,
        sourceBranch: currentBranch,
        remote: config.remote,
        baseBranch,
        targets: portTargets,
        reviewerIds: config.acceptanceReviewerIds,
        setStatus: config.setStatus,
        pageId: config.pageId,
        statusPropertyName: config.statusPropertyName,
        acceptPortAsIs: config.acceptPortAsIs,
        mrTitle: config.mrTitle,
        mrDescription: config.mrDescription,
        gitlabToken: config.gitlabToken,
        gitlabProjectId: config.gitlabProjectId,
        gitlabApiUrl: config.gitlabApiUrl,
        notionToken: config.notionToken,
        notionApiUrl: config.notionApiUrl,
        notionApiVersion: config.notionApiVersion,
        dryRun: config.dryRun,
      });
    } catch (error) {
      const prefix =
        !config.dryRun && mrUrl ? `${config.targetBranch} MR is open (${mrUrl}). ` : '';
      fail(`${prefix}${error?.message || error}`);
    }
  }

  let statusResult = null;
  if (!config.port && !config.pushOnly && config.setStatus) {
    if (config.dryRun) {
      print(
        `[dry-run] Notion status: ${config.setStatus} (page ${config.pageId || 'resolved from branch'})`,
        colors.yellow,
      );
    } else {
      try {
        statusResult = await updateNotionStatus(config);
      } catch (error) {
        const prefix = mrUrl ? `${config.targetBranch} MR is open (${mrUrl}). ` : '';
        fail(`${prefix}${error?.message || error}`);
      }
    }
  }

  const output = {
    workspace: config.workspace,
    branch: currentBranch,
    remote: config.remote,
    remoteBranchExists,
    aheadCount,
    pushed: config.dryRun ? null : willPush,
    pushCommand,
    baseBranch: baseBranch || null,
    targetBranch: openDirectMr ? config.targetBranch : null,
    pushOnly: config.pushOnly,
    autoMerge: config.pushOnly ? null : config.autoMerge,
    autoMergeEnabled:
      config.pushOnly || config.dryRun || !config.autoMerge ? null : autoMergeEnabled,
    autoMergeMessage:
      config.pushOnly || config.dryRun ? null : autoMergeMessage || null,
    dryRun: config.dryRun,
    mrCreated: config.pushOnly ? null : config.dryRun ? null : mrCreated,
    mrIid: config.pushOnly ? null : mrIid,
    mrUrl: config.pushOnly ? null : mrUrl || null,
    reviewerIds: config.pushOnly || config.port ? null : config.reviewerIds,
    pageId: config.pageId || null,
    statusValue: config.port || config.pushOnly ? null : config.setStatus || null,
    statusUpdated: statusResult ? statusResult.updated : null,
    watched: watchEntry ? true : null,
    port: portResult,
  };

  if (config.json) {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(output, null, 2));
    return 0;
  }

  print(`workspace: ${output.workspace}`, colors.dim);
  if (config.envSource) print(`env source: ${config.envSource}`, colors.dim);
  print(
    baseBranch ? `branch: ${output.branch} (cut from ${baseBranch})` : `branch: ${output.branch}`,
    colors.green,
  );
  print(`push: ${output.pushCommand}`, output.pushed ? colors.green : colors.dim);
  if (!openDirectMr) {
    print(`MR to ${baseBranch}: skipped (ticket branches cut from ${baseBranch} ship through ports)`, colors.dim);
  } else if (!config.pushOnly) {
    if (config.dryRun) {
      print('MR: dry-run preview complete', colors.yellow);
    } else if (output.mrUrl) {
      print(`MR: ${output.mrUrl}`, colors.green);
    } else {
      print('MR: created but URL missing from API response', colors.yellow);
    }
    if (!config.port) {
      print(`Reviewers: ${config.reviewerIds.join(', ')} (assignee: MR creator)`, colors.dim);
    }
    if (!config.dryRun) {
      if (!config.autoMerge) {
        print('Auto-merge: off', colors.dim);
      } else if (autoMergeEnabled) {
        print('Auto-merge: enabled (when pipeline succeeds)', colors.green);
      } else {
        print(
          `Auto-merge: failed (${autoMergeMessage || 'unknown reason'})`,
          colors.yellow,
        );
      }
    }
  } else {
    print('MR: skipped (--push-only true)', colors.dim);
  }
  if (statusResult) {
    print(
      statusResult.updated
        ? `Notion status: ${config.setStatus}`
        : `Notion status: ${config.setStatus} (${statusResult.reason || 'unchanged'})`,
      statusResult.updated ? colors.green : colors.dim,
    );
  }
  if (watchEntry) {
    print(
      `Watching MR !${watchEntry.iid}: review threads get fixed automatically, the MR merges once approved, ` +
        'and the ticket is updated after the deploy.',
      colors.dim,
    );
  }
  if (portResult) printPortSummary(portResult);
  return 0;
}

main().catch((error) => {
  print(`Error: ${error?.message || String(error)}`, colors.red);
  process.exit(1);
});

