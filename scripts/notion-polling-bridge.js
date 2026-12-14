#!/usr/bin/env node
/**
 * Notion polling bridge for local Cursor workflows.
 *
 * Purpose:
 * - Poll a Notion database for recently edited pages.
 * - Filter by status/assignee/routing key.
 * - Trigger a local command when a page matches.
 */

import process from 'process';
import path from 'path';
import fs from 'fs/promises';
import fsSync from 'fs';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { buildConfig as buildLaunchConfig, forgetTicket, hasQueuedAgents } from './notion-launch-agent.js';

const TOOLKIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

const SELECTED_WORKSPACE = resolveWorkspaceFromArgv(
  process.argv,
  process.env.NOTION_TOOLKIT_WORKSPACE || process.env.NOTION_WORKSPACE || '',
);
try {
  process.chdir(SELECTED_WORKSPACE);
} catch {
  throw new Error(`Workspace path is not accessible: ${SELECTED_WORKSPACE}`);
}

const DEFAULT_API_URL = 'https://api.notion.com/v1';
const DEFAULT_API_VERSION = '2022-06-28';
const DEFAULT_TRIGGER_STATUS = 'In progress';
const DEFAULT_STATUS_PROPERTY = 'Status';
const DEFAULT_LOCAL_ENV_FILES = ['.notion.local', '.env.local', 'scripts/.notion.local'];
const DEFAULT_POLL_INTERVAL_SECONDS = 15;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_DEDUPE_SECONDS = 120;
const DEFAULT_SINGLE_TICKET_MODE = true;
const DEFAULT_STATE_FILE = '.notion/bridge-state.json';
const BRIDGE_LOG_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_INITIAL_LOOKBACK_SECONDS = 0;
const DEFAULT_AGENT_OUTPUT_DIR = '.notion/intake';
const DEFAULT_CLEANUP_ON_STATUS = true;
const DEFAULT_CLEANUP_STATUS = 'Done(Not released)';
const DEFAULT_WORKTREE_MODE = false;
const DEFAULT_WORKTREE_MAP_FILE = '.notion/worktree-map.json';
const DEFAULT_ACTIVE_TICKETS_FILE = '.notion/active-tickets.md';
const DEFAULT_WORKTREE_AUTO_REMOVE_ON_CLEANUP = true;
const DEFAULT_HANDOFF_ALIAS_MAP_FILE = '.notion/handoff-alias-map.json';
const DEFAULT_ACTIVE_HANDOFFS_FILE = '.notion/active-handoffs.md';
// Disabled by default: merge sync must never regress QA statuses after restart.
const DEFAULT_GITLAB_STATUS_SYNC_ON_MERGE = false;
const DEFAULT_GITLAB_TARGET_BRANCH = 'acceptance';
const DEFAULT_GITLAB_REMOTE = 'origin';
const DEFAULT_GITLAB_MERGED_STATUS = 'Done(Not released)';
const DEFAULT_GITLAB_SYNC_INTERVAL_SECONDS = 30;
const DEFAULT_GITLAB_REVIEW_ON_ASSIGN = false;
const DEFAULT_GITLAB_REVIEW_SKIP_OWN = true;
const DEFAULT_GITLAB_REVIEW_AUTO_DISPATCH = false;
const DEFAULT_GITLAB_REVIEW_AUTO_PUBLISH = false;
const DEFAULT_REVIEW_STATE_FILE = '.notion/review-state.json';
const DEFAULT_GITLAB_MR_WATCH = false;
const DEFAULT_GITLAB_MR_WATCH_REVIEW_INTERVAL_SECONDS = 900;
const DEFAULT_GITLAB_MR_WATCH_DEPLOY_INTERVAL_SECONDS = 900;
const DEFAULT_SLACK_REVIEW_WATCH = false;
const DEFAULT_SLACK_REVIEW_INTERVAL_SECONDS = 60;
// Ordered earliest -> latest. Merge sync only moves tickets forward to the merged status.
const DEFAULT_GITLAB_MERGE_SYNC_STATUS_ORDER = [
  'Triage',
  'Scope',
  'Backlog',
  'Ready for dev',
  'On hold / Blocked',
  'In progress',
  'Done(Not released)',
  'Released',
];
const DEFAULT_ON_MATCH_COMMAND = `node "${path.resolve(
  TOOLKIT_ROOT,
  'scripts/notion-agent-intake.js',
)}" --page-id "$NOTION_TRIGGER_PAGE_ID" --dispatch`;

const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
};

const dedupeMap = new Map();
const cleanupSeenEvents = new Set();
let dispatchChain = Promise.resolve();
let dispatchQueueDepth = 0;
let dispatchInFlight = false;
let dispatchActivePageId = '';
let dispatchStartedAt = '';
let lastGitlabMergeSyncAtMs = 0;
let lastGitlabReviewSyncAtMs = 0;
let lastMrWatchReviewAtMs = 0;
let lastMrWatchDeployAtMs = 0;
let mrWatchChild = null;
let lastSlackReviewAtMs = 0;
let slackReviewChild = null;
let agentLaunchChild = null;
let gitlabSyncConfigWarningPrinted = false;
let gitlabReviewConfigWarningPrinted = false;
let stopping = false;
// Tickets that moved into a trigger status but whose dispatch was refused
// (single-ticket mode busy). pageId -> the statuses seen before that edit, so a
// retry still counts as a transition. Persisted in the state file.
const pendingTriggerPages = new Map();
let bridgeLogFile = '';
let bridgeLogWrites = 0;

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

function rotateBridgeLogIfLarge() {
  try {
    if (fsSync.statSync(bridgeLogFile).size > BRIDGE_LOG_MAX_BYTES) {
      fsSync.renameSync(bridgeLogFile, `${bridgeLogFile}.1`);
    }
  } catch {
    // Missing log file: nothing to rotate.
  }
}

function appendBridgeLog(message) {
  if (!bridgeLogFile) return;
  try {
    if (bridgeLogWrites % 500 === 0) rotateBridgeLogIfLarge();
    bridgeLogWrites += 1;
    const lines = String(message).replace(ANSI_PATTERN, '').split('\n');
    const stamp = new Date().toISOString();
    fsSync.appendFileSync(bridgeLogFile, lines.map((line) => `${stamp} ${line}\n`).join(''));
  } catch {
    // Logging must never stop polling.
  }
}

function print(message, color = '') {
  // eslint-disable-next-line no-console
  console.log(`${color}${message}${colors.reset}`);
  appendBridgeLog(message);
}

function fail(message) {
  throw new Error(message);
}

function normalize(value) {
  return String(value || '').trim().toLowerCase();
}

function parseInteger(value, fallback) {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (Number.isNaN(parsed)) return fallback;
  return parsed;
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = normalize(value);
  if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false;
  return fallback;
}

function resolvePathFromWorkspace(workspacePath, rawPath, fallbackValue = '') {
  const value = String(rawPath || fallbackValue || '').trim();
  if (!value) return '';
  if (path.isAbsolute(value)) return value;
  return path.resolve(workspacePath, value);
}

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((entry) => String(entry || '').trim())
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

function resolveEnvFileCandidate(rawPath) {
  const normalizedPath = String(rawPath || '').trim();
  if (!normalizedPath) return '';
  if (path.isAbsolute(normalizedPath)) return normalizedPath;
  return path.resolve(process.cwd(), normalizedPath);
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

function resolveEnvFileCandidates(args) {
  const explicit = resolveEnvFileCandidate(getOptionalArg(args, 'env-file'));
  const fromEnv = resolveEnvFileCandidate(process.env.NOTION_ENV_FILE);
  const defaults = DEFAULT_LOCAL_ENV_FILES.map((candidate) => resolveEnvFileCandidate(candidate));
  const fromHome = resolveEnvFileCandidate(
    process.env.HOME ? path.join(process.env.HOME, '.config', 'meetric', 'notion.env') : '',
  );
  return uniqueNonEmpty([explicit, fromEnv, ...defaults, fromHome]);
}

async function loadNotionEnvValues(args) {
  const candidates = resolveEnvFileCandidates(args);
  const keys = [
    'NOTION_API_TOKEN',
    'NOTION_API_URL',
    'NOTION_API_VERSION',
    'NOTION_DATABASE_ID',
    'NOTION_DATA_SOURCE_ID',
    'NOTION_TRIGGER_STATUS',
    'NOTION_STATUS_PROPERTY',
    'NOTION_EXTRA_STATUS_TRIGGERS',
    'NOTION_ASSIGNEE_PROPERTY',
    'NOTION_ASSIGNEE_IDS',
    'NOTION_ROUTING_KEY_PROPERTY',
    'NOTION_ROUTING_KEY',
    'NOTION_ON_MATCH_COMMAND',
    'NOTION_POLL_INTERVAL_SECONDS',
    'NOTION_BRIDGE_PAGE_SIZE',
    'NOTION_DEDUPE_SECONDS',
    'NOTION_SINGLE_TICKET_MODE',
    'NOTION_BRIDGE_DRY_RUN',
    'NOTION_BRIDGE_STATE_FILE',
    'NOTION_BRIDGE_INITIAL_LOOKBACK_SECONDS',
    'NOTION_AGENT_OUTPUT_DIR',
    'NOTION_CLEANUP_ON_STATUS',
    'NOTION_CLEANUP_STATUS',
    'NOTION_AGENT_WORKTREE_MODE',
    'NOTION_AGENT_WORKTREE_MAP_FILE',
    'NOTION_AGENT_ACTIVE_TICKETS_FILE',
    'NOTION_AGENT_WORKTREE_AUTO_REMOVE_ON_CLEANUP',
    'NOTION_AGENT_HANDOFF_ALIAS_MAP_FILE',
    'NOTION_AGENT_ACTIVE_HANDOFFS_FILE',
    'GITLAB_TOKEN',
    'GITLAB_PROJECT_ID',
    'GITLAB_API_URL',
    'GITLAB_TARGET_BRANCH',
    'GITLAB_REMOTE',
    'GITLAB_STATUS_SYNC_ON_MERGE',
    'GITLAB_MERGED_NOTION_STATUS',
    'GITLAB_SYNC_INTERVAL_SECONDS',
    'GITLAB_REVIEW_ON_ASSIGN',
    'GITLAB_REVIEW_USER_ID',
    'GITLAB_REVIEW_SKIP_OWN',
    'GITLAB_REVIEW_AUTO_DISPATCH',
    'GITLAB_REVIEW_AUTO_PUBLISH',
    'GITLAB_MR_WATCH',
    'GITLAB_MR_WATCH_REVIEW_INTERVAL_SECONDS',
    'GITLAB_MR_WATCH_DEPLOY_INTERVAL_SECONDS',
    'SLACK_REVIEW_WATCH',
    'SLACK_REVIEW_INTERVAL_SECONDS',
    'NOTION_ENV_FILE',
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
    const hasInterestingKeys = keys.some((key) => String(parsed[key] || '').trim());
    if (!source && hasInterestingKeys) source = candidate;

    for (const key of keys) {
      if (values[key]) continue;
      const nextValue = String(parsed[key] || '').trim();
      if (!nextValue) continue;
      values[key] = nextValue;
    }
  }

  return {
    values,
    source,
    candidates,
  };
}

// Format: "Property=Status" entries separated by ";" or newlines.
function parseStatusTriggers(raw) {
  return String(raw || '')
    .split(/[;\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separatorIndex = entry.indexOf('=');
      const propertyName = separatorIndex > 0 ? entry.slice(0, separatorIndex).trim() : '';
      const status = separatorIndex > 0 ? entry.slice(separatorIndex + 1).trim() : '';
      if (!propertyName || !status) {
        fail(`Invalid NOTION_EXTRA_STATUS_TRIGGERS entry '${entry}'. Use "Property=Status".`);
      }
      return { propertyName, status };
    });
}

function buildStatusTriggers(primaryTrigger, extraTriggers) {
  const triggers = [];
  const seen = new Set();
  for (const trigger of [primaryTrigger, ...extraTriggers]) {
    const key = `${trigger.propertyName}\u0000${normalize(trigger.status)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    triggers.push(trigger);
  }
  return triggers;
}

function formatStatusTriggers(triggers) {
  return triggers.map((trigger) => `'${trigger.propertyName}' = '${trigger.status}'`).join(' OR ');
}

function maskSecret(value) {
  const raw = String(value || '');
  if (!raw) return '';
  if (raw.length <= 8) return `${raw.slice(0, 2)}...${raw.slice(-2)}`;
  return `${raw.slice(0, 4)}...${raw.slice(-4)}`;
}

function buildRuntimeConfig(args, envValues, { cleanupOnly = false } = {}) {
  const rootWorkspace = process.cwd();
  const token = String(process.env.NOTION_API_TOKEN || envValues.NOTION_API_TOKEN || '').trim();
  if (!token && !cleanupOnly) {
    fail(
      'NOTION_API_TOKEN is required. Set it in shell or in an ignored local env file ' +
        '(.notion.local, .env.local, scripts/.notion.local, or --env-file).',
    );
  }

  const databaseId = String(
    process.env.NOTION_DATABASE_ID ||
      envValues.NOTION_DATABASE_ID ||
      getOptionalArg(args, 'database-id'),
  ).trim();
  if (!databaseId && !cleanupOnly) {
    fail('NOTION_DATABASE_ID is required.');
  }
  const dataSourceId = String(
    process.env.NOTION_DATA_SOURCE_ID ||
      envValues.NOTION_DATA_SOURCE_ID ||
      getOptionalArg(args, 'data-source-id'),
  ).trim();

  const stateFileRaw = getOptionalArg(
    args,
    'state-file',
    process.env.NOTION_BRIDGE_STATE_FILE || envValues.NOTION_BRIDGE_STATE_FILE || DEFAULT_STATE_FILE,
  );
  const stateFile = path.isAbsolute(stateFileRaw)
    ? stateFileRaw
    : path.resolve(process.cwd(), stateFileRaw);

  const triggerStatus = String(
    process.env.NOTION_TRIGGER_STATUS ||
      envValues.NOTION_TRIGGER_STATUS ||
      getOptionalArg(args, 'trigger-status', DEFAULT_TRIGGER_STATUS),
  ).trim();
  if (!triggerStatus) {
    fail('NOTION_TRIGGER_STATUS must not be empty.');
  }
  const statusPropertyName = String(
    process.env.NOTION_STATUS_PROPERTY ||
      envValues.NOTION_STATUS_PROPERTY ||
      getOptionalArg(args, 'status-property', DEFAULT_STATUS_PROPERTY),
  ).trim();
  const statusTriggers = buildStatusTriggers(
    { propertyName: statusPropertyName, status: triggerStatus },
    parseStatusTriggers(
      process.env.NOTION_EXTRA_STATUS_TRIGGERS ||
        envValues.NOTION_EXTRA_STATUS_TRIGGERS ||
        getOptionalArg(args, 'extra-status-triggers'),
    ),
  );
  const outputDirRaw = getOptionalArg(
    args,
    'output-dir',
    process.env.NOTION_AGENT_OUTPUT_DIR || envValues.NOTION_AGENT_OUTPUT_DIR || DEFAULT_AGENT_OUTPUT_DIR,
  );
  const outputDir = resolvePathFromWorkspace(rootWorkspace, outputDirRaw, DEFAULT_AGENT_OUTPUT_DIR);
  const worktreeMapFile = resolvePathFromWorkspace(
    rootWorkspace,
    getOptionalArg(
      args,
      'worktree-map-file',
      process.env.NOTION_AGENT_WORKTREE_MAP_FILE ||
        envValues.NOTION_AGENT_WORKTREE_MAP_FILE ||
        DEFAULT_WORKTREE_MAP_FILE,
    ),
    DEFAULT_WORKTREE_MAP_FILE,
  );
  const activeTicketsFile = resolvePathFromWorkspace(
    rootWorkspace,
    getOptionalArg(
      args,
      'active-tickets-file',
      process.env.NOTION_AGENT_ACTIVE_TICKETS_FILE ||
        envValues.NOTION_AGENT_ACTIVE_TICKETS_FILE ||
        DEFAULT_ACTIVE_TICKETS_FILE,
    ),
    DEFAULT_ACTIVE_TICKETS_FILE,
  );
  const handoffAliasMapFile = resolvePathFromWorkspace(
    rootWorkspace,
    getOptionalArg(
      args,
      'handoff-alias-map-file',
      process.env.NOTION_AGENT_HANDOFF_ALIAS_MAP_FILE ||
        envValues.NOTION_AGENT_HANDOFF_ALIAS_MAP_FILE ||
        DEFAULT_HANDOFF_ALIAS_MAP_FILE,
    ),
    DEFAULT_HANDOFF_ALIAS_MAP_FILE,
  );
  const activeHandoffsFile = resolvePathFromWorkspace(
    rootWorkspace,
    getOptionalArg(
      args,
      'active-handoffs-file',
      process.env.NOTION_AGENT_ACTIVE_HANDOFFS_FILE ||
        envValues.NOTION_AGENT_ACTIVE_HANDOFFS_FILE ||
        DEFAULT_ACTIVE_HANDOFFS_FILE,
    ),
    DEFAULT_ACTIVE_HANDOFFS_FILE,
  );

  return {
    rootWorkspace,
    token,
    apiUrl: String(process.env.NOTION_API_URL || envValues.NOTION_API_URL || DEFAULT_API_URL).replace(/\/$/, ''),
    apiVersion: String(
      process.env.NOTION_API_VERSION || envValues.NOTION_API_VERSION || DEFAULT_API_VERSION,
    ).trim(),
    databaseId,
    dataSourceId,
    triggerStatus,
    statusPropertyName,
    statusTriggers,
    assigneePropertyName: String(
      process.env.NOTION_ASSIGNEE_PROPERTY ||
        envValues.NOTION_ASSIGNEE_PROPERTY ||
        getOptionalArg(args, 'assignee-property'),
    ).trim(),
    assigneeIds: new Set(
      parseList(
        process.env.NOTION_ASSIGNEE_IDS ||
          envValues.NOTION_ASSIGNEE_IDS ||
          getOptionalArg(args, 'assignee-ids'),
      ),
    ),
    routingKeyPropertyName: String(
      process.env.NOTION_ROUTING_KEY_PROPERTY ||
        envValues.NOTION_ROUTING_KEY_PROPERTY ||
        getOptionalArg(args, 'routing-key-property'),
    ).trim(),
    routingKey: String(
      process.env.NOTION_ROUTING_KEY ||
        envValues.NOTION_ROUTING_KEY ||
        getOptionalArg(args, 'routing-key'),
    ).trim(),
    onMatchCommand: String(
      process.env.NOTION_ON_MATCH_COMMAND ||
        envValues.NOTION_ON_MATCH_COMMAND ||
        getOptionalArg(args, 'on-match-command', DEFAULT_ON_MATCH_COMMAND),
    ).trim(),
    pollIntervalMs:
      Math.max(
        3,
        parseInteger(
          getOptionalArg(
            args,
            'poll-interval-seconds',
            process.env.NOTION_POLL_INTERVAL_SECONDS ||
              envValues.NOTION_POLL_INTERVAL_SECONDS ||
              String(DEFAULT_POLL_INTERVAL_SECONDS),
          ),
          DEFAULT_POLL_INTERVAL_SECONDS,
        ),
      ) * 1000,
    pageSize: Math.min(
      100,
      Math.max(
        1,
        parseInteger(
          getOptionalArg(
            args,
            'page-size',
            process.env.NOTION_BRIDGE_PAGE_SIZE ||
              envValues.NOTION_BRIDGE_PAGE_SIZE ||
              String(DEFAULT_PAGE_SIZE),
          ),
          DEFAULT_PAGE_SIZE,
        ),
      ),
    ),
    dedupeWindowMs:
      Math.max(
        0,
        parseInteger(
          getOptionalArg(
            args,
            'dedupe-seconds',
            process.env.NOTION_DEDUPE_SECONDS ||
              envValues.NOTION_DEDUPE_SECONDS ||
              String(DEFAULT_DEDUPE_SECONDS),
          ),
          DEFAULT_DEDUPE_SECONDS,
        ),
      ) * 1000,
    singleTicketMode: parseBoolean(
      getOptionalArg(
        args,
        'single-ticket-mode',
        process.env.NOTION_SINGLE_TICKET_MODE ||
          envValues.NOTION_SINGLE_TICKET_MODE ||
          String(DEFAULT_SINGLE_TICKET_MODE),
      ),
      DEFAULT_SINGLE_TICKET_MODE,
    ),
    initialLookbackSeconds: Math.max(
      0,
      parseInteger(
        getOptionalArg(
          args,
          'initial-lookback-seconds',
          process.env.NOTION_BRIDGE_INITIAL_LOOKBACK_SECONDS ||
            envValues.NOTION_BRIDGE_INITIAL_LOOKBACK_SECONDS ||
            String(DEFAULT_INITIAL_LOOKBACK_SECONDS),
        ),
        DEFAULT_INITIAL_LOOKBACK_SECONDS,
      ),
    ),
    stateFile,
    dryRun: parseBoolean(
      getOptionalArg(
        args,
        'dry-run',
        process.env.NOTION_BRIDGE_DRY_RUN || envValues.NOTION_BRIDGE_DRY_RUN || 'false',
      ),
      false,
    ),
    outputDir,
    cleanupOnStatus: parseBoolean(
      getOptionalArg(
        args,
        'cleanup-on-status',
        process.env.NOTION_CLEANUP_ON_STATUS ||
          envValues.NOTION_CLEANUP_ON_STATUS ||
          String(DEFAULT_CLEANUP_ON_STATUS),
      ),
      DEFAULT_CLEANUP_ON_STATUS,
    ),
    cleanupStatus: String(
      getOptionalArg(
        args,
        'cleanup-status',
        process.env.NOTION_CLEANUP_STATUS || envValues.NOTION_CLEANUP_STATUS || DEFAULT_CLEANUP_STATUS,
      ),
    ).trim(),
    worktreeMode: parseBoolean(
      getOptionalArg(
        args,
        'worktree-mode',
        process.env.NOTION_AGENT_WORKTREE_MODE ||
          envValues.NOTION_AGENT_WORKTREE_MODE ||
          String(DEFAULT_WORKTREE_MODE),
      ),
      DEFAULT_WORKTREE_MODE,
    ),
    worktreeMapFile,
    activeTicketsFile,
    handoffAliasMapFile,
    activeHandoffsFile,
    worktreeAutoRemoveOnCleanup: parseBoolean(
      getOptionalArg(
        args,
        'worktree-auto-remove-on-cleanup',
        process.env.NOTION_AGENT_WORKTREE_AUTO_REMOVE_ON_CLEANUP ||
          envValues.NOTION_AGENT_WORKTREE_AUTO_REMOVE_ON_CLEANUP ||
          String(DEFAULT_WORKTREE_AUTO_REMOVE_ON_CLEANUP),
      ),
      DEFAULT_WORKTREE_AUTO_REMOVE_ON_CLEANUP,
    ),
    gitlabToken: String(process.env.GITLAB_TOKEN || envValues.GITLAB_TOKEN || '').trim(),
    gitlabProjectId: String(process.env.GITLAB_PROJECT_ID || envValues.GITLAB_PROJECT_ID || '').trim(),
    gitlabApiUrl: String(process.env.GITLAB_API_URL || envValues.GITLAB_API_URL || '').trim(),
    gitlabTargetBranch: String(
      process.env.GITLAB_TARGET_BRANCH ||
        envValues.GITLAB_TARGET_BRANCH ||
        DEFAULT_GITLAB_TARGET_BRANCH,
    ).trim(),
    gitlabRemote: String(
      process.env.GITLAB_REMOTE || envValues.GITLAB_REMOTE || DEFAULT_GITLAB_REMOTE,
    ).trim(),
    gitlabStatusSyncOnMerge: parseBoolean(
      getOptionalArg(
        args,
        'gitlab-status-sync-on-merge',
        process.env.GITLAB_STATUS_SYNC_ON_MERGE ||
          envValues.GITLAB_STATUS_SYNC_ON_MERGE ||
          String(DEFAULT_GITLAB_STATUS_SYNC_ON_MERGE),
      ),
      DEFAULT_GITLAB_STATUS_SYNC_ON_MERGE,
    ),
    gitlabMergedNotionStatus: String(
      process.env.GITLAB_MERGED_NOTION_STATUS ||
        envValues.GITLAB_MERGED_NOTION_STATUS ||
        DEFAULT_GITLAB_MERGED_STATUS,
    ).trim(),
    gitlabMergeSyncStatusOrder: parseStatusOrderList(
      process.env.GITLAB_MERGE_SYNC_STATUS_ORDER || envValues.GITLAB_MERGE_SYNC_STATUS_ORDER,
      DEFAULT_GITLAB_MERGE_SYNC_STATUS_ORDER,
    ),
    gitlabSyncIntervalMs:
      Math.max(
        5,
        parseInteger(
          getOptionalArg(
            args,
            'gitlab-sync-interval-seconds',
            process.env.GITLAB_SYNC_INTERVAL_SECONDS ||
              envValues.GITLAB_SYNC_INTERVAL_SECONDS ||
              String(DEFAULT_GITLAB_SYNC_INTERVAL_SECONDS),
          ),
          DEFAULT_GITLAB_SYNC_INTERVAL_SECONDS,
        ),
      ) * 1000,
    gitlabReviewOnAssign: parseBoolean(
      getOptionalArg(
        args,
        'gitlab-review-on-assign',
        process.env.GITLAB_REVIEW_ON_ASSIGN ||
          envValues.GITLAB_REVIEW_ON_ASSIGN ||
          String(DEFAULT_GITLAB_REVIEW_ON_ASSIGN),
      ),
      DEFAULT_GITLAB_REVIEW_ON_ASSIGN,
    ),
    gitlabReviewUserId: String(
      process.env.GITLAB_REVIEW_USER_ID || envValues.GITLAB_REVIEW_USER_ID || '',
    ).trim(),
    gitlabReviewSkipOwn: parseBoolean(
      getOptionalArg(
        args,
        'gitlab-review-skip-own',
        process.env.GITLAB_REVIEW_SKIP_OWN ||
          envValues.GITLAB_REVIEW_SKIP_OWN ||
          String(DEFAULT_GITLAB_REVIEW_SKIP_OWN),
      ),
      DEFAULT_GITLAB_REVIEW_SKIP_OWN,
    ),
    gitlabReviewAutoDispatch: parseBoolean(
      getOptionalArg(
        args,
        'gitlab-review-auto-dispatch',
        process.env.GITLAB_REVIEW_AUTO_DISPATCH ||
          envValues.GITLAB_REVIEW_AUTO_DISPATCH ||
          String(DEFAULT_GITLAB_REVIEW_AUTO_DISPATCH),
      ),
      DEFAULT_GITLAB_REVIEW_AUTO_DISPATCH,
    ),
    gitlabReviewAutoPublish: parseBoolean(
      getOptionalArg(
        args,
        'gitlab-review-auto-publish',
        process.env.GITLAB_REVIEW_AUTO_PUBLISH ||
          envValues.GITLAB_REVIEW_AUTO_PUBLISH ||
          String(DEFAULT_GITLAB_REVIEW_AUTO_PUBLISH),
      ),
      DEFAULT_GITLAB_REVIEW_AUTO_PUBLISH,
    ),
    gitlabReviewStateFile: resolvePathFromWorkspace(
      rootWorkspace,
      DEFAULT_REVIEW_STATE_FILE,
      DEFAULT_REVIEW_STATE_FILE,
    ),
    gitlabMrWatch: parseBoolean(
      getOptionalArg(
        args,
        'gitlab-mr-watch',
        process.env.GITLAB_MR_WATCH || envValues.GITLAB_MR_WATCH || String(DEFAULT_GITLAB_MR_WATCH),
      ),
      DEFAULT_GITLAB_MR_WATCH,
    ),
    gitlabMrWatchReviewIntervalMs:
      Math.max(
        60,
        parseInteger(
          process.env.GITLAB_MR_WATCH_REVIEW_INTERVAL_SECONDS ||
            envValues.GITLAB_MR_WATCH_REVIEW_INTERVAL_SECONDS,
          DEFAULT_GITLAB_MR_WATCH_REVIEW_INTERVAL_SECONDS,
        ),
      ) * 1000,
    gitlabMrWatchDeployIntervalMs:
      Math.max(
        60,
        parseInteger(
          process.env.GITLAB_MR_WATCH_DEPLOY_INTERVAL_SECONDS ||
            envValues.GITLAB_MR_WATCH_DEPLOY_INTERVAL_SECONDS,
          DEFAULT_GITLAB_MR_WATCH_DEPLOY_INTERVAL_SECONDS,
        ),
      ) * 1000,
    slackReviewWatch: parseBoolean(
      getOptionalArg(
        args,
        'slack-review-watch',
        process.env.SLACK_REVIEW_WATCH || envValues.SLACK_REVIEW_WATCH || String(DEFAULT_SLACK_REVIEW_WATCH),
      ),
      DEFAULT_SLACK_REVIEW_WATCH,
    ),
    slackReviewIntervalMs:
      Math.max(
        30,
        parseInteger(
          process.env.SLACK_REVIEW_INTERVAL_SECONDS || envValues.SLACK_REVIEW_INTERVAL_SECONDS,
          DEFAULT_SLACK_REVIEW_INTERVAL_SECONDS,
        ),
      ) * 1000,
  };
}

function parseStatusOrderList(rawValue, fallbackList) {
  const fallback = Array.isArray(fallbackList) ? fallbackList.slice() : [];
  const raw = String(rawValue || '').trim();
  if (!raw) return fallback;
  const parsed = raw
    .split('|')
    .map((entry) => String(entry || '').trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : fallback;
}

function statusRank(statusText, statusOrder) {
  const needle = normalize(statusText);
  if (!needle) return -1;
  const order = Array.isArray(statusOrder) ? statusOrder : [];
  for (let index = 0; index < order.length; index += 1) {
    if (normalize(order[index]) === needle) return index;
  }
  return -1;
}

function canAdvanceNotionStatus(currentStatus, targetStatus, statusOrder) {
  const currentRank = statusRank(currentStatus, statusOrder);
  const targetRank = statusRank(targetStatus, statusOrder);
  if (targetRank < 0) {
    return {
      allowed: false,
      reason: `target status '${targetStatus}' is not in GITLAB_MERGE_SYNC_STATUS_ORDER`,
    };
  }
  if (currentRank < 0) {
    return {
      allowed: false,
      reason: `current status '${currentStatus || '(empty)'}' is unknown; refusing to overwrite`,
    };
  }
  if (currentRank >= targetRank) {
    return {
      allowed: false,
      reason: `current status '${currentStatus}' is at/after '${targetStatus}'; refusing regression`,
    };
  }
  return { allowed: true, reason: 'ok' };
}

function normalizeTextList(values) {
  const out = [];
  for (const value of values) {
    const text = String(value || '').trim();
    if (!text) continue;
    out.push(text);
  }
  return out;
}

function plainTextFromRichText(entries) {
  const list = Array.isArray(entries) ? entries : [];
  return normalizeTextList(list.map((entry) => String(entry?.plain_text || '').trim())).join('');
}

function propertyValueToText(property) {
  if (!property || typeof property !== 'object') return '';
  const type = String(property.type || '').trim();

  if (type === 'status') return String(property.status?.name || '').trim();
  if (type === 'select') return String(property.select?.name || '').trim();
  if (type === 'multi_select') {
    return normalizeTextList((property.multi_select || []).map((entry) => entry?.name)).join(', ');
  }
  if (type === 'rich_text') return plainTextFromRichText(property.rich_text);
  if (type === 'title') return plainTextFromRichText(property.title);
  if (type === 'people') {
    return normalizeTextList((property.people || []).map((person) => person?.name || person?.id)).join(', ');
  }
  if (type === 'email') return String(property.email || '').trim();
  if (type === 'phone_number') return String(property.phone_number || '').trim();
  if (type === 'url') return String(property.url || '').trim();
  if (type === 'number') return property.number === null || property.number === undefined ? '' : String(property.number);
  if (type === 'checkbox') return property.checkbox ? 'true' : 'false';
  if (type === 'date') return String(property.date?.start || '').trim();
  if (type === 'formula') {
    const formula = property.formula || {};
    if (formula.type === 'string') return String(formula.string || '').trim();
    if (formula.type === 'number') return formula.number === null || formula.number === undefined ? '' : String(formula.number);
    if (formula.type === 'boolean') return formula.boolean ? 'true' : 'false';
    if (formula.type === 'date') return String(formula.date?.start || '').trim();
    return '';
  }
  return '';
}

function findPropertyByName(page, propertyName) {
  const properties = page?.properties && typeof page.properties === 'object' ? page.properties : {};
  if (propertyName && properties[propertyName]) return properties[propertyName];
  return null;
}

function findPropertyByType(page, propertyType) {
  const properties = page?.properties && typeof page.properties === 'object' ? page.properties : {};
  for (const property of Object.values(properties)) {
    if (String(property?.type || '').trim() === propertyType) return property;
  }
  return null;
}

function resolvePageTitle(page) {
  const titleProperty = findPropertyByType(page, 'title');
  const text = propertyValueToText(titleProperty);
  return text || String(page?.id || '').trim();
}

function resolveStatusText(page, statusPropertyName) {
  const explicit = findPropertyByName(page, statusPropertyName);
  const explicitText = propertyValueToText(explicit);
  if (explicitText) return explicitText;

  const statusLike = findPropertyByType(page, 'status') || findPropertyByType(page, 'select');
  return propertyValueToText(statusLike);
}

// Unlike resolveStatusText, an empty watched property stays empty so one status
// property can never be read as another (the board has several status properties).
function resolveTriggerStatuses(page, config) {
  const statuses = {};
  for (const trigger of config.statusTriggers) {
    if (Object.prototype.hasOwnProperty.call(statuses, trigger.propertyName)) continue;
    const property = findPropertyByName(page, trigger.propertyName);
    statuses[trigger.propertyName] = property
      ? propertyValueToText(property)
      : trigger.propertyName === config.statusPropertyName
        ? resolveStatusText(page, trigger.propertyName)
        : '';
  }
  return statuses;
}

function findMatchingStatusTrigger(config, statuses) {
  return (
    config.statusTriggers.find(
      (trigger) => normalize(statuses?.[trigger.propertyName]) === normalize(trigger.status),
    ) || null
  );
}

// Decide whether a poll saw a ticket move into a trigger status. A ticket whose
// dispatch was refused earlier is compared against the statuses it had before
// that edit (pendingPrevious), so the retry still counts as a transition.
export function detectTriggerTransition(
  config,
  { hadPreviousStatus, previousStatuses, currentStatuses, pendingPrevious = null },
) {
  const baselineKnown = Boolean(pendingPrevious) || Boolean(hadPreviousStatus);
  const before = pendingPrevious || previousStatuses || {};
  const previousTrigger = baselineKnown ? findMatchingStatusTrigger(config, before) : null;
  const enteredTrigger =
    baselineKnown && !previousTrigger ? findMatchingStatusTrigger(config, currentStatuses) : null;
  return { previousStatuses: before, previousTrigger, enteredTrigger };
}

// A ticket that entered the trigger status but has no assignee yet keeps waiting
// (re-checked every poll) instead of losing its transition to the filter.
export function shouldWaitForAssignee(filterResult, enteredTrigger) {
  return Boolean(enteredTrigger) && Boolean(filterResult?.awaitingAssignee);
}

function formatTicketStatuses(statuses) {
  return Object.entries(statuses || {})
    .map(([propertyName, value]) => `${propertyName}='${value || ''}'`)
    .join(', ');
}

function resolveAssigneeIds(page, assigneePropertyName) {
  const explicit = findPropertyByName(page, assigneePropertyName);
  const source = explicit || findPropertyByType(page, 'people');
  if (!source || String(source.type || '').trim() !== 'people') return [];
  return normalizeTextList((source.people || []).map((person) => String(person?.id || '').trim()));
}

function evaluateFilters({ config, page }) {
  const pageId = String(page?.id || '').trim();
  if (!pageId) return { matched: false, reason: 'Page id is missing from query result.' };

  const statuses = resolveTriggerStatuses(page, config);
  const matchedTrigger = findMatchingStatusTrigger(config, statuses);
  if (!matchedTrigger) {
    return {
      matched: false,
      reason: `Status (${formatTicketStatuses(statuses)}) does not match trigger ${formatStatusTriggers(config.statusTriggers)}.`,
    };
  }
  const status = statuses[matchedTrigger.propertyName];

  const assigneeIds = resolveAssigneeIds(page, config.assigneePropertyName);
  if (config.assigneeIds.size > 0) {
    const matchesAssignee = assigneeIds.some((id) => config.assigneeIds.has(id));
    if (!matchesAssignee) {
      return {
        matched: false,
        reason: `Assignee mismatch. Page assignees=[${assigneeIds.join(', ')}], expected any of [${Array.from(config.assigneeIds).join(', ')}].`,
        // Nobody is assigned yet: the person who moved it will usually assign themselves
        // next, so the move into the trigger status must still count once they do.
        awaitingAssignee: assigneeIds.length === 0,
      };
    }
  }

  if (config.routingKey) {
    if (!config.routingKeyPropertyName) {
      return {
        matched: false,
        reason: 'NOTION_ROUTING_KEY is set but NOTION_ROUTING_KEY_PROPERTY is missing.',
      };
    }
    const routingProperty = findPropertyByName(page, config.routingKeyPropertyName);
    const routingValue = propertyValueToText(routingProperty);
    if (!routingValue) {
      return {
        matched: false,
        reason: `Routing key property '${config.routingKeyPropertyName}' is empty.`,
      };
    }
    if (normalize(routingValue) !== normalize(config.routingKey)) {
      return {
        matched: false,
        reason: `Routing key mismatch. Page='${routingValue}', expected='${config.routingKey}'.`,
      };
    }
  }

  return {
    matched: true,
    reason: 'Matched all configured filters.',
    metadata: {
      status,
      assigneeIds,
      title: resolvePageTitle(page),
    },
  };
}

async function notionRequest(config, endpointPath, { method = 'GET', body = null } = {}) {
  const endpoint = endpointPath.startsWith('/')
    ? `${config.apiUrl}${endpointPath}`
    : `${config.apiUrl}/${endpointPath}`;
  const response = await fetch(endpoint, {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Notion-Version': config.apiVersion,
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
    const message =
      payload?.message ||
      payload?.code ||
      payload?.error ||
      `HTTP ${response.status}`;
    fail(`Notion API request failed: ${String(message).slice(0, 400)}`);
  }

  return payload || {};
}

function parseGitlabProjectPathFromRemote(remoteUrlRaw) {
  const remoteUrl = String(remoteUrlRaw || '').trim();
  if (!remoteUrl) return '';
  const sshMatch = remoteUrl.match(/^[^@]+@([^:]+):(.+)$/);
  if (sshMatch) {
    return String(sshMatch[2] || '').replace(/\.git$/i, '').trim();
  }
  try {
    const asUrl = new URL(remoteUrl);
    return String(asUrl.pathname || '').replace(/^\/+/, '').replace(/\.git$/i, '').trim();
  } catch {
    return '';
  }
}

function inferGitlabApiUrl(remoteUrlRaw) {
  const remoteUrl = String(remoteUrlRaw || '').trim();
  if (!remoteUrl) return 'https://gitlab.com/api/v4';
  const sshMatch = remoteUrl.match(/^[^@]+@([^:]+):(.+)$/);
  if (sshMatch) return `https://${String(sshMatch[1] || '').trim()}/api/v4`;
  try {
    const asUrl = new URL(remoteUrl);
    return `${asUrl.protocol}//${asUrl.host}/api/v4`;
  } catch {
    return 'https://gitlab.com/api/v4';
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

async function updateNotionPageStatus(config, pageId, targetStatus) {
  const statusValue = String(targetStatus || '').trim();
  if (!statusValue) return { updated: false, reason: 'empty target status' };
  const page = await notionRequest(config, `/pages/${encodeURIComponent(pageId)}`, {
    method: 'GET',
  });
  const properties = page?.properties || {};
  const statusProperty = properties?.[config.statusPropertyName];
  if (!statusProperty) {
    return {
      updated: false,
      reason: `status property "${config.statusPropertyName}" not found`,
    };
  }
  const currentStatus = resolveStatusText(page, config.statusPropertyName);
  if (normalize(currentStatus) === normalize(statusValue)) {
    return { updated: false, reason: 'already set' };
  }
  const type = String(statusProperty?.type || '').trim();
  let payload = null;
  if (type === 'status') payload = { status: { name: statusValue } };
  else if (type === 'select') payload = { select: { name: statusValue } };
  else {
    return {
      updated: false,
      reason: `unsupported status property type "${type}"`,
    };
  }
  await notionRequest(config, `/pages/${encodeURIComponent(pageId)}`, {
    method: 'PATCH',
    body: {
      properties: {
        [config.statusPropertyName]: payload,
      },
    },
  });
  return { updated: true, reason: 'updated' };
}

function resolveQueryTarget(config) {
  const dataSourceId = String(config.dataSourceId || '').trim();
  if (dataSourceId) {
    return {
      endpoint: `/data_sources/${dataSourceId}/query`,
      id: dataSourceId,
      type: 'data_source',
    };
  }

  return {
    endpoint: `/databases/${config.databaseId}/query`,
    id: String(config.databaseId || ''),
    type: 'database',
  };
}

async function queryDatabaseSince(config, cursorIso, options = {}) {
  const pages = [];
  let nextCursor = '';
  let requestCount = 0;
  const target = resolveQueryTarget(config);
  const logProgress = Boolean(options.logProgress);

  do {
    const body = {
      page_size: config.pageSize,
      sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }],
    };

    if (cursorIso) {
      body.filter = {
        timestamp: 'last_edited_time',
        last_edited_time: {
          on_or_after: cursorIso,
        },
      };
    }
    if (nextCursor) body.start_cursor = nextCursor;

    const data = await notionRequest(config, target.endpoint, {
      method: 'POST',
      body,
    });

    const results = Array.isArray(data?.results) ? data.results : [];
    for (const entry of results) {
      if (String(entry?.object || '').trim() !== 'page') continue;
      pages.push(entry);
    }

    requestCount += 1;
    if (logProgress) {
      print(
        `Baseline query page ${requestCount}: ${pages.length} ticket(s) so far...`,
        colors.dim,
      );
    }

    if (data?.has_more && data?.next_cursor) {
      nextCursor = String(data.next_cursor || '').trim();
    } else {
      nextCursor = '';
    }
  } while (nextCursor);

  pages.sort((left, right) => {
    const leftTs = Date.parse(String(left?.last_edited_time || ''));
    const rightTs = Date.parse(String(right?.last_edited_time || ''));
    return (Number.isFinite(leftTs) ? leftTs : 0) - (Number.isFinite(rightTs) ? rightTs : 0);
  });

  return pages;
}

function buildTicketStatusSnapshot(pages, config) {
  const ticketStatuses = {};
  for (const page of pages) {
    const pageId = String(page?.id || '').trim();
    if (!pageId) continue;
    ticketStatuses[pageId] = resolveTriggerStatuses(page, config);
  }
  return ticketStatuses;
}

function buildDedupeKey(pageId, editedAt, statusText) {
  return [String(pageId || ''), String(editedAt || ''), String(statusText || '')].join('|');
}

async function lookupIngestedTicket(config, pageId) {
  const id = String(pageId || '').trim();
  if (!id) return null;
  const worktreeMap = await readJsonFileSafe(config.worktreeMapFile, { tickets: {} });
  const worktree = worktreeMap?.tickets?.[id];
  if (worktree && typeof worktree === 'object') {
    return {
      worktreePath: String(worktree.worktreePath || '').trim(),
      branch: String(worktree.branch || '').trim(),
    };
  }
  const aliasMap = await readJsonFileSafe(config.handoffAliasMapFile, { aliases: {} });
  const alias = aliasMap?.aliases?.[id];
  if (alias && typeof alias === 'object') {
    return {
      worktreePath: String(alias.worktreePath || '').trim(),
      branch: String(alias.branch || '').trim(),
    };
  }
  return null;
}

async function cleanupTicketIntakeArtifacts(config, pageId) {
  const id = String(pageId || '').trim();
  if (!id) return { removedFiles: 0, removedAssetDir: false };

  let removedFiles = 0;
  let removedAssetDir = false;
  const outputDir = path.resolve(config.outputDir);
  try {
    const entries = await fs.readdir(outputDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = String(entry.name || '');
      if (!name.startsWith(`${id}-`)) continue;
      await fs.rm(path.join(outputDir, name), { force: true });
      removedFiles += 1;
    }
  } catch {
    // ignore when output directory doesn't exist yet
  }

  const assetsDir = path.join(outputDir, 'assets', id);
  try {
    await fs.rm(assetsDir, { recursive: true, force: true });
    removedAssetDir = true;
  } catch {
    removedAssetDir = false;
  }

  return { removedFiles, removedAssetDir };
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
    child.on('exit', (code, signal) => {
      resolve({
        code: Number(code || 0),
        signal: signal || '',
        stdout,
        stderr,
      });
    });
  });
}

async function readJsonFileSafe(filePath, fallbackValue) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallbackValue;
  }
}

async function writeJsonFile(filePath, payload) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

async function resolveGitlabProjectRef(config) {
  const explicit = String(config.gitlabProjectId || '').trim();
  if (explicit) return explicit;
  if (!config.gitlabRemote) return '';
  const remoteResult = await runCommandCapture(
    'git',
    ['remote', 'get-url', config.gitlabRemote],
    { cwd: config.rootWorkspace, env: process.env },
  );
  if (remoteResult.signal || remoteResult.code !== 0) return '';
  const remoteUrl = String(remoteResult.stdout || '').trim();
  if (!remoteUrl) return '';
  const inferredPath = parseGitlabProjectPathFromRemote(remoteUrl);
  if (!inferredPath) return '';
  if (!config.gitlabApiUrl) {
    config.gitlabApiUrl = inferGitlabApiUrl(remoteUrl);
  }
  return encodeURIComponent(inferredPath);
}

async function syncMergedMergeRequestsToNotion(config) {
  if (!config.gitlabStatusSyncOnMerge) {
    return { attempted: false, checked: 0, updated: 0, skipped: 0 };
  }
  const now = Date.now();
  if (now - lastGitlabMergeSyncAtMs < config.gitlabSyncIntervalMs) {
    return { attempted: false, checked: 0, updated: 0, skipped: 0 };
  }
  lastGitlabMergeSyncAtMs = now;

  if (!config.gitlabToken || !config.gitlabProjectRef) {
    if (!gitlabSyncConfigWarningPrinted) {
      print(
        'GitLab merge sync disabled: configure GITLAB_TOKEN and GITLAB_PROJECT_ID (or resolvable git remote).',
        colors.dim,
      );
      gitlabSyncConfigWarningPrinted = true;
    }
    return { attempted: false, checked: 0, updated: 0, skipped: 0 };
  }

  const mapData = await readJsonFileSafe(config.worktreeMapFile, { tickets: {} });
  const tickets = mapData?.tickets && typeof mapData.tickets === 'object' ? mapData.tickets : {};
  const entries = Object.values(tickets).filter((entry) => entry && typeof entry === 'object');
  let checked = 0;
  let updated = 0;
  let skipped = 0;
  let mapDirty = false;
  const targetStatus = String(
    config.gitlabMergedNotionStatus || config.cleanupStatus || DEFAULT_GITLAB_MERGED_STATUS,
  ).trim();

  for (const entry of entries) {
    const pageId = String(entry.pageId || '').trim();
    const branch = String(entry.branch || '').trim();
    if (!pageId || !branch) continue;
    if (entry.mergeSyncCompleted) {
      skipped += 1;
      continue;
    }
    checked += 1;
    try {
      const mrs = await gitlabRequest(
        config,
        `/projects/${config.gitlabProjectRef}/merge_requests?state=merged&source_branch=${encodeURIComponent(
          branch,
        )}&target_branch=${encodeURIComponent(config.gitlabTargetBranch)}&order_by=updated_at&sort=desc&per_page=1`,
        { method: 'GET' },
      );
      const mergedList = Array.isArray(mrs) ? mrs : [];
      if (mergedList.length === 0) continue;
      const mergedMr = mergedList[0] || {};
      const mergedAt = String(mergedMr.merged_at || '').trim();
      const mrIid = String(mergedMr.iid || '').trim();
      const dedupeKey = `merged-sync|${pageId}|${mrIid}|${mergedAt}`;
      if (shouldSkipAsDuplicate(dedupeKey, config.dedupeWindowMs)) continue;

      const page = await notionRequest(config, `/pages/${encodeURIComponent(pageId)}`, {
        method: 'GET',
      });
      const currentStatus = resolveStatusText(page, config.statusPropertyName);
      const advanceCheck = canAdvanceNotionStatus(
        currentStatus,
        targetStatus,
        config.gitlabMergeSyncStatusOrder,
      );

      if (!advanceCheck.allowed) {
        skipped += 1;
        tickets[pageId] = {
          ...entry,
          status: currentStatus || entry.status || '',
          mergeSyncCompleted: true,
          mergeSyncSkippedReason: advanceCheck.reason,
          mergeSyncedAt: new Date().toISOString(),
          mergeSyncMrIid: mrIid || entry.mergeSyncMrIid || '',
          mergeSyncMergedAt: mergedAt || entry.mergeSyncMergedAt || '',
          updatedAt: new Date().toISOString(),
        };
        mapDirty = true;
        print(
          `Merge sync skipped page ${pageId}: ${advanceCheck.reason}`,
          colors.dim,
        );
        continue;
      }

      const statusResult = await updateNotionPageStatus(config, pageId, targetStatus);
      tickets[pageId] = {
        ...entry,
        status: statusResult.updated ? targetStatus : currentStatus || entry.status || '',
        mergeSyncCompleted: true,
        mergeSyncedAt: new Date().toISOString(),
        mergeSyncMrIid: mrIid || '',
        mergeSyncMergedAt: mergedAt || '',
        updatedAt: new Date().toISOString(),
      };
      mapDirty = true;

      if (statusResult.updated) {
        updated += 1;
        const mrUrl = String(mergedMr.web_url || '').trim();
        print(
          `Merge sync: page ${pageId} set to '${targetStatus}'` +
            (mrUrl ? ` from MR ${mrUrl}` : '.'),
          colors.green,
        );
      } else {
        skipped += 1;
        print(
          `Merge sync skipped page ${pageId}: ${statusResult.reason || 'not updated'}`,
          colors.dim,
        );
      }
    } catch (error) {
      print(
        `Merge sync warning for page ${pageId} (${branch}): ${error?.message || String(error)}`,
        colors.yellow,
      );
    }
  }

  if (mapDirty) {
    await writeJsonFile(config.worktreeMapFile, { ...mapData, tickets });
    await writeActiveTicketsIndex(config, tickets);
  }

  return { attempted: true, checked, updated, skipped };
}

async function resolveGitlabReviewerUserId(config) {
  const explicit = Number(config.gitlabReviewUserId || 0);
  if (Number.isSafeInteger(explicit) && explicit > 0) return explicit;
  const me = await gitlabRequest(config, '/user', { method: 'GET' });
  return Number(me?.id || 0) || 0;
}

async function writeReviewHandoffForMr(config, mrIid) {
  const script = path.resolve(TOOLKIT_ROOT, 'scripts/notion-mr-review.js');
  const args = ['--workspace', config.rootWorkspace, '--mr-iid', String(mrIid)];
  if (config.gitlabReviewAutoDispatch) {
    args.push('--dispatch', '--background', 'true');
    args.push('--auto-publish', config.gitlabReviewAutoPublish ? 'true' : 'false');
  }
  const result = await runCommandCapture('node', [script, ...args], {
    cwd: config.rootWorkspace,
    env: process.env,
  });
  const stdout = String(result.stdout || '').trim();
  const stderr = String(result.stderr || '').trim();
  if (stdout) print(stdout, colors.dim);
  if (result.code !== 0) {
    fail(stderr || stdout || `review handoff failed for MR !${mrIid}`);
  }
}

async function syncAssignedMergeRequestReviews(config) {
  if (!config.gitlabReviewOnAssign) {
    return { attempted: false, checked: 0, written: 0, skipped: 0 };
  }
  const now = Date.now();
  if (now - lastGitlabReviewSyncAtMs < config.gitlabSyncIntervalMs) {
    return { attempted: false, checked: 0, written: 0, skipped: 0 };
  }
  lastGitlabReviewSyncAtMs = now;

  if (!config.gitlabToken || !config.gitlabProjectRef) {
    if (!gitlabReviewConfigWarningPrinted) {
      print(
        'GitLab review handoff disabled: configure GITLAB_TOKEN and GITLAB_PROJECT_ID (or resolvable git remote).',
        colors.dim,
      );
      gitlabReviewConfigWarningPrinted = true;
    }
    return { attempted: false, checked: 0, written: 0, skipped: 0 };
  }

  const userId = await resolveGitlabReviewerUserId(config);
  if (!userId) {
    print('GitLab review handoff skipped: could not resolve current GitLab user id.', colors.yellow);
    return { attempted: true, checked: 0, written: 0, skipped: 0 };
  }

  const assigned = await gitlabRequest(
    config,
    `/projects/${config.gitlabProjectRef}/merge_requests?state=opened&reviewer_id=${encodeURIComponent(
      String(userId),
    )}&per_page=50&order_by=updated_at&sort=desc`,
    { method: 'GET' },
  );
  const mrs = Array.isArray(assigned) ? assigned : [];
  const state = await readJsonFileSafe(config.gitlabReviewStateFile, {
    baselineReady: false,
    knownMrIids: [],
    handoffs: {},
  });
  const known = new Set((state.knownMrIids || []).map((value) => String(value)));

  if (!state.baselineReady) {
    for (const mr of mrs) {
      const iid = String(mr?.iid || '').trim();
      if (iid) known.add(iid);
    }
    await writeJsonFile(config.gitlabReviewStateFile, {
      ...state,
      baselineReady: true,
      userId,
      knownMrIids: [...known],
      updatedAt: new Date().toISOString(),
    });
    print(
      `Review baseline captured for ${known.size} assigned MR(s); only new reviewer assignments will write a handoff.`,
      colors.dim,
    );
    return { attempted: true, checked: mrs.length, written: 0, skipped: mrs.length };
  }

  let written = 0;
  let skipped = 0;
  let checked = 0;
  for (const mr of mrs) {
    const iid = String(mr?.iid || '').trim();
    if (!iid) continue;
    checked += 1;
    if (known.has(iid)) {
      skipped += 1;
      continue;
    }
    if (mr?.draft || mr?.work_in_progress) {
      skipped += 1;
      continue;
    }
    if (config.gitlabReviewSkipOwn && Number(mr?.author?.id) === Number(userId)) {
      known.add(iid);
      skipped += 1;
      continue;
    }

    known.add(iid);
    await writeJsonFile(config.gitlabReviewStateFile, {
      ...state,
      baselineReady: true,
      userId,
      knownMrIids: [...known],
      updatedAt: new Date().toISOString(),
    });

    if (config.dryRun) {
      print(`[dry-run] review handoff: MR !${iid} ${String(mr?.title || '').trim()}`, colors.yellow);
      written += 1;
      continue;
    }

    try {
      await writeReviewHandoffForMr(config, iid);
      written += 1;
      print(
        config.gitlabReviewAutoDispatch
          ? `Review agent dispatched for MR !${iid}${
              config.gitlabReviewAutoPublish ? ' (auto-publish on)' : ' (handoff only, no auto comments)'
            }.`
          : `Review handoff ready for MR !${iid}: attach @notion-review-${iid}.md in a new Cursor chat.`,
        colors.green,
      );
    } catch (error) {
      print(`Review handoff warning for MR !${iid}: ${error?.message || String(error)}`, colors.yellow);
    }
  }

  return { attempted: true, checked, written, skipped };
}

// Runs `notion-mr-watch.js` without awaiting it: a fix agent can take minutes and must not
// stall ticket polling. Output is relayed into the bridge log.
function runMrWatchPassIfDue(config) {
  if (!config.gitlabMrWatch || mrWatchChild) return;
  const now = Date.now();
  const reviewDue = now - lastMrWatchReviewAtMs >= config.gitlabMrWatchReviewIntervalMs;
  const deployDue = now - lastMrWatchDeployAtMs >= config.gitlabMrWatchDeployIntervalMs;
  if (!reviewDue && !deployDue) return;
  if (reviewDue) lastMrWatchReviewAtMs = now;
  if (deployDue) lastMrWatchDeployAtMs = now;
  const phase = reviewDue && deployDue ? 'all' : reviewDue ? 'review' : 'deploy';
  const script = path.resolve(TOOLKIT_ROOT, 'scripts/notion-mr-watch.js');
  const args = [script, '--workspace', config.rootWorkspace, '--phase', phase];
  if (config.dryRun) args.push('--dry-run', 'true');
  const child = spawn('node', args, {
    cwd: config.rootWorkspace,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  mrWatchChild = child;
  const relay = (chunk) => {
    for (const line of String(chunk || '').split(/\r?\n/)) {
      if (line.trim()) print(`[mr-watch] ${line}`);
    }
  };
  child.stdout.on('data', relay);
  child.stderr.on('data', relay);
  child.on('exit', (code) => {
    mrWatchChild = null;
    if (code) print(`[mr-watch] ${phase} pass exited with code ${code}`, colors.yellow);
  });
  child.on('error', (error) => {
    mrWatchChild = null;
    print(`[mr-watch] could not start: ${error?.message || error}`, colors.yellow);
  });
}

// Ticket agents wait in a queue while NOTION_AGENT_LAUNCH_MAX_PARALLEL of them are working.
function startQueuedAgentsIfAny(config) {
  if (config.dryRun || agentLaunchChild || !hasQueuedAgents(config.rootWorkspace)) return;
  const script = path.resolve(TOOLKIT_ROOT, 'scripts/notion-launch-agent.js');
  const child = spawn('node', [script, '--workspace', config.rootWorkspace, '--drain'], {
    cwd: config.rootWorkspace,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  agentLaunchChild = child;
  const relay = (chunk) => {
    for (const line of String(chunk || '').split(/\r?\n/)) {
      if (line.trim()) print(`[launch] ${line}`);
    }
  };
  child.stdout.on('data', relay);
  child.stderr.on('data', relay);
  child.on('exit', () => {
    agentLaunchChild = null;
  });
  child.on('error', (error) => {
    agentLaunchChild = null;
    print(`[launch] could not start: ${error?.message || error}`, colors.yellow);
  });
}

// Runs `notion-slack-review.js` without awaiting it, like mr-watch: a review agent can take
// many minutes. Output is relayed into the bridge log.
function runSlackReviewPassIfDue(config) {
  if (!config.slackReviewWatch || slackReviewChild) return;
  const now = Date.now();
  if (now - lastSlackReviewAtMs < config.slackReviewIntervalMs) return;
  lastSlackReviewAtMs = now;
  const script = path.resolve(TOOLKIT_ROOT, 'scripts/notion-slack-review.js');
  const args = [script, '--workspace', config.rootWorkspace];
  if (config.dryRun) args.push('--dry-run', 'true');
  const child = spawn('node', args, {
    cwd: config.rootWorkspace,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  slackReviewChild = child;
  const relay = (chunk) => {
    for (const line of String(chunk || '').split(/\r?\n/)) {
      if (line.trim()) print(`[slack-review] ${line}`);
    }
  };
  child.stdout.on('data', relay);
  child.stderr.on('data', relay);
  child.on('exit', (code) => {
    slackReviewChild = null;
    if (code) print(`[slack-review] pass exited with code ${code}`, colors.yellow);
  });
  child.on('error', (error) => {
    slackReviewChild = null;
    print(`[slack-review] could not start: ${error?.message || error}`, colors.yellow);
  });
}

async function writeActiveTicketsIndex(config, ticketsMap) {
  const tickets = ticketsMap && typeof ticketsMap === 'object' ? ticketsMap : {};
  const rows = Object.values(tickets)
    .filter((entry) => entry && typeof entry === 'object')
    .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
  const body = [
    '# Active Notion Tickets',
    '',
    `Updated: ${new Date().toISOString()}`,
    '',
    rows.length === 0 ? '_No active worktree tickets tracked._' : '| Ticket | Status | Branch | Worktree |',
    ...(rows.length === 0 ? [] : ['|---|---|---|---|']),
    ...rows.map((entry) => {
      const ticket = String(entry.pageId || '').trim() || '(unknown)';
      const status = String(entry.status || '').trim() || '(unknown)';
      const branch = String(entry.branch || '').trim() || '(unknown)';
      const worktree = String(entry.worktreePath || '').trim() || '(unknown)';
      return `| ${ticket} | ${status} | \`${branch}\` | \`${worktree}\` |`;
    }),
    '',
  ].join('\n');
  await fs.mkdir(path.dirname(config.activeTicketsFile), { recursive: true });
  await fs.writeFile(config.activeTicketsFile, body.endsWith('\n') ? body : `${body}\n`, 'utf8');
}

async function cleanupTicketWorktreeTracking(config, pageId, statusText, pageTitle) {
  if (!config.worktreeMode) {
    return { tracked: false, removedEntry: false, removedWorktree: false, removeError: '' };
  }
  const id = String(pageId || '').trim();
  if (!id) return { tracked: false, removedEntry: false, removedWorktree: false, removeError: '' };

  const mapData = await readJsonFileSafe(config.worktreeMapFile, { tickets: {} });
  const tickets = mapData?.tickets && typeof mapData.tickets === 'object' ? mapData.tickets : {};
  const ticketEntry = tickets[id];
  if (!ticketEntry || typeof ticketEntry !== 'object') {
    return { tracked: false, removedEntry: false, removedWorktree: false, removeError: '' };
  }

  let removedWorktree = false;
  let removeError = '';
  const worktreePath = String(ticketEntry.worktreePath || '').trim();
  if (config.worktreeAutoRemoveOnCleanup && worktreePath) {
    const safetyCheck = await evaluateWorktreeCleanupSafety(config, worktreePath);
    if (!safetyCheck.safeToRemove) {
      removeError = safetyCheck.reason || 'worktree removal blocked by safety guard';
    } else if (safetyCheck.reason === 'worktree path already missing') {
      removedWorktree = true;
    } else {
      try {
        // Throws when the ticket agent is still running, so its worktree stays in place.
        await forgetTicket(buildLaunchConfig(config.rootWorkspace), id);
        const result = await runCommandCapture(
          'git',
          ['worktree', 'remove', '--force', worktreePath],
          { cwd: config.rootWorkspace, env: process.env },
        );
        if (!result.signal && result.code === 0) {
          removedWorktree = true;
        } else {
          const details = String(result.stderr || result.stdout || '').trim();
          // Treat "not a working tree" / missing path as already cleaned up.
          if (/not a working tree|no such file|does not exist/i.test(details)) {
            removedWorktree = true;
          } else {
            removeError =
              details || `exit code ${result.code}${result.signal ? ` signal ${result.signal}` : ''}`;
          }
        }
      } catch (error) {
        removeError = String(error?.message || error || 'unknown git worktree remove error');
      }
    }
  }

  const canRemoveEntry = !config.worktreeAutoRemoveOnCleanup || removedWorktree || !worktreePath;
  if (canRemoveEntry) {
    delete tickets[id];
  } else {
    tickets[id] = {
      ...ticketEntry,
      status: String(statusText || '').trim() || ticketEntry.status || '',
      pageTitle: String(pageTitle || '').trim() || ticketEntry.pageTitle || '',
      cleanupPending: true,
      cleanupError: removeError,
      updatedAt: new Date().toISOString(),
    };
  }

  await writeJsonFile(config.worktreeMapFile, { ...mapData, tickets });
  await writeActiveTicketsIndex(config, tickets);
  return {
    tracked: true,
    removedEntry: canRemoveEntry,
    removedWorktree,
    removeError,
  };
}

async function evaluateWorktreeCleanupSafety(config, worktreePath) {
  try {
    await fs.access(worktreePath);
  } catch {
    // Path already gone (manual delete / prior cleanup). Safe to drop map entry.
    return {
      safeToRemove: true,
      reason: 'worktree path already missing',
    };
  }

  const statusResult = await runCommandCapture('git', ['-C', worktreePath, 'status', '--porcelain=v1'], {
    cwd: config.rootWorkspace,
    env: process.env,
  });
  if (statusResult.code !== 0 || statusResult.signal) {
    const details = String(statusResult.stderr || statusResult.stdout || '').trim();
    return {
      safeToRemove: false,
      reason: details || 'unable to verify worktree status before cleanup',
    };
  }
  if (String(statusResult.stdout || '').trim()) {
    return {
      safeToRemove: false,
      reason: 'worktree has uncommitted changes; auto-remove skipped',
    };
  }

  const branchResult = await runCommandCapture('git', ['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: config.rootWorkspace,
    env: process.env,
  });
  if (branchResult.code !== 0 || branchResult.signal) {
    const details = String(branchResult.stderr || branchResult.stdout || '').trim();
    return {
      safeToRemove: false,
      reason: details || 'unable to resolve worktree branch before cleanup',
    };
  }
  const localBranch = String(branchResult.stdout || '').trim();
  if (!localBranch || localBranch === 'HEAD') {
    return {
      safeToRemove: false,
      reason: 'unable to resolve a local branch name before cleanup',
    };
  }

  const preferredRemoteRef = `refs/remotes/origin/${localBranch}`;
  const preferredRemoteCheck = await runCommandCapture(
    'git',
    ['-C', worktreePath, 'show-ref', '--verify', '--quiet', preferredRemoteRef],
    { cwd: config.rootWorkspace, env: process.env },
  );
  let remoteBranchRef = '';
  if (preferredRemoteCheck.code === 0 && !preferredRemoteCheck.signal) {
    remoteBranchRef = `origin/${localBranch}`;
  } else {
    const remoteListResult = await runCommandCapture(
      'git',
      ['-C', worktreePath, 'for-each-ref', '--format=%(refname:short)', `refs/remotes/*/${localBranch}`],
      { cwd: config.rootWorkspace, env: process.env },
    );
    if (remoteListResult.code !== 0 || remoteListResult.signal) {
      const details = String(remoteListResult.stderr || remoteListResult.stdout || '').trim();
      return {
        safeToRemove: false,
        reason: details || `unable to verify remote branch for ${localBranch}`,
      };
    }
    const refs = String(remoteListResult.stdout || '')
      .split(/\r?\n/)
      .map((line) => String(line || '').trim())
      .filter(Boolean)
      .filter((line) => !line.endsWith('/HEAD'));
    if (refs.length > 0) {
      remoteBranchRef = refs[0];
    }
  }
  if (!remoteBranchRef) {
    return {
      safeToRemove: false,
      reason: `remote branch '${localBranch}' does not exist yet; auto-remove skipped`,
    };
  }

  const aheadResult = await runCommandCapture(
    'git',
    ['-C', worktreePath, 'rev-list', '--count', `${remoteBranchRef}..HEAD`],
    { cwd: config.rootWorkspace, env: process.env },
  );
  const aheadCount = Number.parseInt(String(aheadResult.stdout || '').trim(), 10);
  if (aheadResult.code !== 0 || aheadResult.signal || !Number.isFinite(aheadCount)) {
    const details = String(aheadResult.stderr || aheadResult.stdout || '').trim();
    return {
      safeToRemove: false,
      reason: details || `unable to verify push state against ${remoteBranchRef}`,
    };
  }
  if (aheadCount > 0) {
    return {
      safeToRemove: false,
      reason: `worktree branch is ahead of ${remoteBranchRef} by ${aheadCount} commit(s); auto-remove skipped`,
    };
  }
  return { safeToRemove: true, reason: '' };
}

async function writeActiveHandoffsIndex(config, aliasesMap) {
  const aliases = aliasesMap && typeof aliasesMap === 'object' ? aliasesMap : {};
  const rows = Object.entries(aliases)
    .map(([pageId, entry]) => ({
      pageId,
      aliasFile: String(entry?.aliasFile || '').trim(),
      branch: String(entry?.branch || '').trim(),
      worktreePath: String(entry?.worktreePath || '').trim(),
      updatedAt: String(entry?.updatedAt || '').trim(),
    }))
    .filter((entry) => entry.aliasFile)
    .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
  const body = [
    '# Active Notion Handoff Aliases',
    '',
    `Updated: ${new Date().toISOString()}`,
    '',
    rows.length === 0 ? '_No active handoff aliases tracked._' : '| Ticket | Alias file | Branch | Worktree |',
    ...(rows.length === 0 ? [] : ['|---|---|---|---|']),
    ...rows.map((entry) => {
      const ticket = String(entry.pageId || '').trim() || '(unknown)';
      const aliasFile = String(entry.aliasFile || '').trim() || '(unknown)';
      const branch = String(entry.branch || '').trim() || '(unknown)';
      const worktree = String(entry.worktreePath || '').trim() || '(unknown)';
      return `| ${ticket} | \`${aliasFile}\` | \`${branch}\` | \`${worktree}\` |`;
    }),
    '',
  ].join('\n');
  await fs.mkdir(path.dirname(config.activeHandoffsFile), { recursive: true });
  await fs.writeFile(config.activeHandoffsFile, body.endsWith('\n') ? body : `${body}\n`, 'utf8');
}

async function cleanupTicketRootHandoffAlias(config, pageId) {
  const id = String(pageId || '').trim();
  if (!id) {
    return {
      tracked: false,
      removedEntry: false,
      removedAliasFile: false,
      removedShortcut: false,
      removeError: '',
    };
  }
  const mapData = await readJsonFileSafe(config.handoffAliasMapFile, { aliases: {} });
  const aliases = mapData?.aliases && typeof mapData.aliases === 'object' ? mapData.aliases : {};
  const aliasEntry = aliases[id];
  if (!aliasEntry || typeof aliasEntry !== 'object') {
    return {
      tracked: false,
      removedEntry: false,
      removedAliasFile: false,
      removedShortcut: false,
      removeError: '',
    };
  }

  let removedAliasFile = false;
  let removedShortcut = false;
  let removeError = '';
  const aliasPath = path.isAbsolute(String(aliasEntry.aliasPath || '').trim())
    ? String(aliasEntry.aliasPath || '').trim()
    : path.resolve(config.rootWorkspace, String(aliasEntry.aliasFile || '').trim());
  if (aliasPath) {
    try {
      await fs.rm(aliasPath, { force: true });
      removedAliasFile = true;
    } catch (error) {
      removeError = String(error?.message || error || 'unknown alias cleanup error');
    }
  }

  const shortcutPathRaw = String(aliasEntry.shortcutPath || '').trim();
  const shortcutPath = shortcutPathRaw
    ? path.isAbsolute(shortcutPathRaw)
      ? shortcutPathRaw
      : path.resolve(config.rootWorkspace, shortcutPathRaw)
    : '';
  if (shortcutPath) {
    try {
      await fs.rm(shortcutPath, { recursive: true, force: true });
      removedShortcut = true;
    } catch (error) {
      const detail = String(error?.message || error || 'unknown worktree shortcut cleanup error');
      removeError = removeError ? `${removeError}; ${detail}` : detail;
    }
  }

  delete aliases[id];
  await writeJsonFile(config.handoffAliasMapFile, { ...mapData, aliases });
  await writeActiveHandoffsIndex(config, aliases);
  return {
    tracked: true,
    removedEntry: true,
    removedAliasFile,
    removedShortcut,
    removeError,
  };
}

function shouldSkipAsDuplicate(key, dedupeWindowMs) {
  if (!key || dedupeWindowMs <= 0) return false;

  const now = Date.now();
  for (const [existingKey, timestamp] of dedupeMap.entries()) {
    if (now - timestamp > dedupeWindowMs) dedupeMap.delete(existingKey);
  }

  const previous = dedupeMap.get(key);
  if (previous && now - previous <= dedupeWindowMs) return true;

  dedupeMap.set(key, now);
  return false;
}

function buildBusyReason() {
  if (dispatchInFlight) {
    const pageInfo = dispatchActivePageId ? `page ${dispatchActivePageId}` : 'another page';
    const startedInfo = dispatchStartedAt ? ` (started ${dispatchStartedAt})` : '';
    return `Single-ticket mode is active; dispatch already running for ${pageInfo}${startedInfo}.`;
  }
  if (dispatchQueueDepth > 0) {
    return `Single-ticket mode is active; dispatch queue already contains ${dispatchQueueDepth} pending job(s).`;
  }
  return 'Single-ticket mode is active; another ticket is already being processed.';
}

function queueCommandExecution(config, context) {
  if (config.singleTicketMode && (dispatchInFlight || dispatchQueueDepth > 0)) {
    return {
      queued: false,
      reason: buildBusyReason(),
    };
  }

  dispatchQueueDepth += 1;
  dispatchChain = dispatchChain
    .then(async () => {
      dispatchQueueDepth = Math.max(0, dispatchQueueDepth - 1);
      dispatchInFlight = true;
      dispatchActivePageId = String(context?.page?.id || '');
      dispatchStartedAt = new Date().toISOString();
      try {
        await executeOnMatchCommand(config, context);
      } finally {
        dispatchInFlight = false;
        dispatchActivePageId = '';
        dispatchStartedAt = '';
      }
    })
    .catch((error) => {
      dispatchInFlight = false;
      dispatchActivePageId = '';
      dispatchStartedAt = '';
      print(`Dispatch error: ${error?.message || String(error)}`, colors.red);
    });

  return {
    queued: true,
    reason: 'Queued local command dispatch.',
  };
}

function executeOnMatchCommand(config, context) {
  const command = String(config.onMatchCommand || '').trim();
  if (!command) {
    print('No NOTION_ON_MATCH_COMMAND configured; skipping command dispatch.', colors.yellow);
    return Promise.resolve();
  }

  const env = {
    ...process.env,
    NOTION_TRIGGER_PAGE_ID: String(context.page.id || ''),
    NOTION_TRIGGER_PAGE_TITLE: String(context.pageTitle || ''),
    NOTION_TRIGGER_DATABASE_ID: String(config.databaseId || ''),
    NOTION_TRIGGER_DATA_SOURCE_ID: String(config.dataSourceId || ''),
    NOTION_TRIGGER_STATUS: String(context.statusText || ''),
    NOTION_TRIGGER_PAGE_EDITED_AT: String(context.editedAt || ''),
  };

  if (config.dryRun) {
    print(`[dry-run] Would run command: ${command}`, colors.yellow);
    return Promise.resolve();
  }

  print(`Running command: ${command}`, colors.cyan);

  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', command], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    relayChildOutput(child.stdout, '');
    relayChildOutput(child.stderr, colors.red);

    child.on('exit', (code, signal) => {
      if (signal) {
        print(`Command exited by signal: ${signal}`, colors.red);
      } else if (code === 0) {
        print('Command finished successfully.', colors.green);
      } else {
        print(`Command failed with exit code: ${code}`, colors.red);
      }
      if (signal || code !== 0) {
        print(
          `Intake for page ${context.page.id} did not finish. Move the ticket out of and back into the trigger status, or run: notion-auto intake --workspace "${process.cwd()}" --page-id ${context.page.id} --dispatch`,
          colors.yellow,
        );
      }
      resolve();
    });

    child.on('error', (error) => {
      print(`Failed to start command: ${error?.message || String(error)}`, colors.red);
      resolve();
    });
  });
}

function relayChildOutput(stream, color) {
  if (!stream) return;
  let buffered = '';
  stream.on('data', (chunk) => {
    buffered += String(chunk || '');
    const lines = buffered.split('\n');
    buffered = lines.pop();
    for (const line of lines) {
      if (line.trim()) print(line.trimEnd(), color);
    }
  });
  stream.on('end', () => {
    if (buffered.trim()) print(buffered.trimEnd(), color);
  });
}

async function writeStateFile(stateFilePath, payload) {
  await fs.mkdir(path.dirname(stateFilePath), { recursive: true });
  const withPending = {
    ...payload,
    pendingTriggerPages: Object.fromEntries(pendingTriggerPages),
  };
  await fs.writeFile(stateFilePath, `${JSON.stringify(withPending, null, 2)}\n`, 'utf8');
}

// A refused dispatch must survive a bridge restart: the new baseline would
// otherwise record the ticket as already in the trigger status.
async function restorePendingTriggerPages(stateFilePath) {
  try {
    const previous = JSON.parse(await fs.readFile(stateFilePath, 'utf8'));
    const entries = Object.entries(previous?.pendingTriggerPages || {});
    for (const [pageId, statuses] of entries) {
      if (pageId) pendingTriggerPages.set(pageId, statuses || {});
    }
    if (entries.length > 0) {
      print(`Restored ${entries.length} ticket(s) waiting for intake from the previous run.`, colors.yellow);
    }
  } catch {
    // No previous state file.
  }
}

async function fetchPendingTriggerPages(config, alreadyFetched) {
  const pages = [];
  for (const pageId of Array.from(pendingTriggerPages.keys())) {
    if (alreadyFetched.has(pageId)) continue;
    try {
      pages.push(
        await notionRequest(config, `/pages/${encodeURIComponent(pageId)}`, { method: 'GET' }),
      );
    } catch (error) {
      const message = String(error?.message || error);
      if (/object_not_found|could not find|404|archived/i.test(message)) {
        pendingTriggerPages.delete(pageId);
        print(`Dropped waiting ticket ${pageId}: ${message.slice(0, 200)}`, colors.yellow);
      } else {
        print(`Could not re-check waiting ticket ${pageId}: ${message.slice(0, 200)}`, colors.yellow);
      }
    }
  }
  return pages;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isoWithLookback(seconds) {
  const ms = Math.max(0, Number(seconds || 0)) * 1000;
  return new Date(Date.now() - ms).toISOString();
}

function isIsoAfter(left, right) {
  const leftTs = Date.parse(String(left || ''));
  const rightTs = Date.parse(String(right || ''));
  if (!Number.isFinite(leftTs) && !Number.isFinite(rightTs)) return false;
  if (!Number.isFinite(leftTs)) return false;
  if (!Number.isFinite(rightTs)) return true;
  return leftTs > rightTs;
}

function printUsage() {
  print('');
  print('Notion polling bridge', colors.cyan);
  print('');
  print('Usage:');
  print('  node scripts/notion-polling-bridge.js --database-id <id>');
  print('');
  print('Optional flags:');
  print('  --workspace <path>');
  print('  --env-file <path>');
  print('  --database-id <id>');
  print('  --data-source-id <id>');
  print('  --trigger-status "<label>"');
  print('  --status-property "<name>"');
  print('  --extra-status-triggers "Support Status=In Progress;Other Status=Doing"');
  print('  --assignee-property "<name>"');
  print('  --assignee-ids abc,def');
  print('  --routing-key-property "<name>"');
  print('  --routing-key "<value>"');
  print('  --on-match-command "<shell command>"');
  print('  --poll-interval-seconds 15');
  print('  --page-size 100');
  print('  --dedupe-seconds 120');
  print('  --single-ticket-mode true|false');
  print('  --state-file .notion/bridge-state.json');
  print('  --initial-lookback-seconds 0');
  print('  --output-dir .notion/intake');
  print('  --cleanup-on-status true|false');
  print('  --cleanup-status "Done(Not released)"');
  print('  --worktree-mode true|false');
  print('  --worktree-map-file .notion/worktree-map.json');
  print('  --active-tickets-file .notion/active-tickets.md');
  print('  --handoff-alias-map-file .notion/handoff-alias-map.json');
  print('  --active-handoffs-file .notion/active-handoffs.md');
  print('  --worktree-auto-remove-on-cleanup true|false');
  print('  --cleanup-page-id <id>   one-shot: clean up after this ticket (intake files, handoff alias,');
  print('                           worktree if clean and pushed) and exit; needs no Notion token');
  print('  --gitlab-status-sync-on-merge true|false');
  print('  --gitlab-sync-interval-seconds 30');
  print('  --gitlab-review-on-assign true|false');
  print('  --gitlab-review-auto-dispatch true|false');
  print('  --gitlab-review-auto-publish true|false');
  print('  --dry-run true|false');
  print('');
}

async function runPollingLoop(config) {
  const startedAt = new Date().toISOString();
  let cursorIso = startedAt;
  let ticketStatuses = {};
  await restorePendingTriggerPages(config.stateFile);
  await writeStateFile(config.stateFile, {
    startedAt,
    pid: process.pid,
    cursor: cursorIso,
    lastPollAt: null,
    lastError: null,
    running: true,
    baselineReady: false,
    databaseId: config.databaseId,
    dataSourceId: config.dataSourceId || null,
    triggerStatus: config.triggerStatus,
    ticketStatuses,
  });
  print(
    'Capturing ticket status baseline (large databases can take a minute)...',
    colors.dim,
  );
  const baselinePages = await queryDatabaseSince(config, '', { logProgress: true });
  ticketStatuses = buildTicketStatusSnapshot(baselinePages, config);
  cursorIso = new Date().toISOString();
  await writeStateFile(config.stateFile, {
    startedAt,
    pid: process.pid,
    cursor: cursorIso,
    lastPollAt: null,
    lastError: null,
    running: true,
    baselineReady: true,
    databaseId: config.databaseId,
    dataSourceId: config.dataSourceId || null,
    triggerStatus: config.triggerStatus,
    ticketStatuses,
  });
  print(
    `Status baseline captured for ${Object.keys(ticketStatuses).length} ticket(s); only future transitions into ${formatStatusTriggers(config.statusTriggers)} will dispatch.`,
    colors.dim,
  );
  print(`Polling cursor set to now: ${cursorIso}`, colors.dim);

  while (!stopping) {
    const pollStartedAt = new Date().toISOString();
    let nextCursorIso = cursorIso;
    let matchedCount = 0;
    let ignoredCount = 0;
    let polledCount = 0;
    let lastError = '';

    try {
      const pages = await queryDatabaseSince(config, cursorIso);
      polledCount = pages.length;
      if (pendingTriggerPages.size > 0) {
        const fetchedIds = new Set(pages.map((page) => String(page?.id || '').trim()));
        pages.push(...(await fetchPendingTriggerPages(config, fetchedIds)));
      }

      for (const page of pages) {
        const pageId = String(page?.id || '').trim();
        const editedAt = String(page?.last_edited_time || '').trim();
        if (isIsoAfter(editedAt, nextCursorIso)) nextCursorIso = editedAt;
        const statusText = resolveStatusText(page, config.statusPropertyName);
        const pageTitle = resolvePageTitle(page);
        const currentStatuses = resolveTriggerStatuses(page, config);
        const hadPreviousStatus = Object.prototype.hasOwnProperty.call(ticketStatuses, pageId);
        // Any trigger property can start intake, but a ticket already in a trigger
        // status on one property must not dispatch again when another one follows.
        const pendingPrevious = pendingTriggerPages.get(pageId) || null;
        const { previousStatuses, previousTrigger, enteredTrigger } = detectTriggerTransition(
          config,
          {
            hadPreviousStatus,
            previousStatuses: hadPreviousStatus ? ticketStatuses[pageId] || {} : {},
            currentStatuses,
            pendingPrevious,
          },
        );
        const enteredTriggerStatus = Boolean(enteredTrigger);
        if (pageId) ticketStatuses[pageId] = currentStatuses;
        // Only a refused dispatch below keeps the ticket waiting; every other
        // outcome (dispatched, left the trigger status, filtered out) settles it.
        if (pageId) pendingTriggerPages.delete(pageId);

        if (config.cleanupOnStatus && config.cleanupStatus) {
          const isCleanupStatus = normalize(statusText) === normalize(config.cleanupStatus);
          if (isCleanupStatus) {
            const cleanupKey = `cleanup|${pageId}|${editedAt}|${normalize(statusText)}`;
            if (!cleanupSeenEvents.has(cleanupKey)) {
              cleanupSeenEvents.add(cleanupKey);
              const cleanupResult = await cleanupTicketIntakeArtifacts(config, pageId);
              if (cleanupResult.removedFiles > 0 || cleanupResult.removedAssetDir) {
                print(
                  `Cleanup for page ${pageId} (${pageTitle}): removed prompt/context files=${cleanupResult.removedFiles}, assets=${cleanupResult.removedAssetDir ? 'yes' : 'no'}.`,
                  colors.dim,
                );
              }
              const worktreeCleanup = await cleanupTicketWorktreeTracking(
                config,
                pageId,
                statusText,
                pageTitle,
              );
              if (worktreeCleanup.tracked) {
                if (worktreeCleanup.removedEntry) {
                  print(`Worktree tracking removed for page ${pageId}.`, colors.dim);
                }
                if (worktreeCleanup.removedWorktree) {
                  print(`Worktree removed for page ${pageId}.`, colors.dim);
                }
                if (worktreeCleanup.removeError) {
                  print(
                    `Worktree cleanup pending for page ${pageId}: ${worktreeCleanup.removeError}`,
                    colors.yellow,
                  );
                }
              }
              const rootAliasCleanup = await cleanupTicketRootHandoffAlias(config, pageId);
              if (rootAliasCleanup.tracked) {
                if (rootAliasCleanup.removedEntry) {
                  print(`Root handoff alias tracking removed for page ${pageId}.`, colors.dim);
                }
                if (rootAliasCleanup.removedAliasFile) {
                  print(`Root handoff alias file removed for page ${pageId}.`, colors.dim);
                }
                if (rootAliasCleanup.removedShortcut) {
                  print(`Worktree shortcut removed for page ${pageId}.`, colors.dim);
                }
                if (rootAliasCleanup.removeError) {
                  print(
                    `Root handoff alias cleanup warning for page ${pageId}: ${rootAliasCleanup.removeError}`,
                    colors.yellow,
                  );
                }
              }
            }
          }
        }

        const filterResult = evaluateFilters({ config, page });
        if (!filterResult.matched) {
          ignoredCount += 1;
          if (pageId && shouldWaitForAssignee(filterResult, enteredTrigger)) {
            // Keep the pre-move statuses so assigning the ticket later still dispatches it.
            pendingTriggerPages.set(pageId, previousStatuses);
            if (!pendingPrevious) {
              print(
                `Waiting for an assignee on page ${pageId} (${pageTitle}): it moved into ${formatTicketStatuses(currentStatuses)} with nobody assigned. Intake runs once you assign yourself.`,
                colors.yellow,
              );
            }
          } else if (pageId) {
            print(`Ignored page ${pageId}: ${filterResult.reason}`, colors.dim);
          }
          continue;
        }
        const matchedStatusText = String(filterResult.metadata?.status || statusText).trim();
        const matchedPageTitle = String(filterResult.metadata?.title || pageTitle || pageId).trim();
        if (!enteredTriggerStatus) {
          ignoredCount += 1;
          const ingested = await lookupIngestedTicket(config, pageId);
          if (ingested) {
            print(
              `Ignored page ${pageId} (${matchedPageTitle}): already ingested` +
                (ingested.branch ? ` on ${ingested.branch}` : '') +
                `; a later Notion edit (sprint/intake) is not a new trigger.`,
              colors.dim,
            );
          } else {
            const transitionReason = !hadPreviousStatus
              ? 'no previous status baseline exists'
              : previousTrigger
                ? `already in trigger status ${previousTrigger.propertyName}='${previousStatuses[previousTrigger.propertyName]}' before this edit (now ${formatTicketStatuses(currentStatuses)})`
                : `status remained ${formatTicketStatuses(currentStatuses)} (previously ${formatTicketStatuses(previousStatuses)})`;
            print(
              `Ignored page ${pageId} (${matchedPageTitle}): ${transitionReason}; no trigger-status transition detected.`,
              colors.dim,
            );
          }
          continue;
        }
        const dedupeKey = buildDedupeKey(
          pageId,
          editedAt,
          `${enteredTrigger.propertyName}=${currentStatuses[enteredTrigger.propertyName]}`,
        );
        if (shouldSkipAsDuplicate(dedupeKey, config.dedupeWindowMs)) {
          ignoredCount += 1;
          print(`Ignored duplicate event for page ${pageId}.`, colors.dim);
          continue;
        }

        const queueResult = queueCommandExecution(config, {
          page,
          statusText: matchedStatusText,
          pageTitle: matchedPageTitle,
          editedAt,
        });
        if (!queueResult.queued) {
          ignoredCount += 1;
          // Keep the ticket waiting and forget the dedupe key so a later poll
          // dispatches it once the running intake finishes.
          dedupeMap.delete(dedupeKey);
          pendingTriggerPages.set(pageId, previousStatuses);
          if (!pendingPrevious) {
            print(
              `Waiting to dispatch page ${pageId} (${matchedPageTitle}): ${queueResult.reason} Will retry every poll.`,
              colors.yellow,
            );
          }
          continue;
        }

        matchedCount += 1;
        print(`Matched page ${pageId} (${matchedPageTitle}) -> dispatching local command.`, colors.green);
      }

      const mergeSyncResult = await syncMergedMergeRequestsToNotion(config);
      if (mergeSyncResult.attempted && (mergeSyncResult.updated > 0 || mergeSyncResult.skipped > 0)) {
        print(
          `Merge sync complete: checked=${mergeSyncResult.checked} updated=${mergeSyncResult.updated} skipped=${mergeSyncResult.skipped}`,
          colors.dim,
        );
      }

      runMrWatchPassIfDue(config);
      runSlackReviewPassIfDue(config);
      startQueuedAgentsIfAny(config);

      const reviewSyncResult = await syncAssignedMergeRequestReviews(config);
      if (reviewSyncResult.attempted && reviewSyncResult.written > 0) {
        print(
          `Review assign sync: checked=${reviewSyncResult.checked} written=${reviewSyncResult.written} skipped=${reviewSyncResult.skipped}`,
          colors.dim,
        );
      }

      cursorIso = nextCursorIso;
      await writeStateFile(config.stateFile, {
        startedAt,
        pid: process.pid,
        cursor: cursorIso,
        lastPollAt: pollStartedAt,
        lastError: null,
        running: true,
        baselineReady: true,
        databaseId: config.databaseId,
        dataSourceId: config.dataSourceId || null,
        triggerStatus: config.triggerStatus,
        ticketStatuses,
        stats: {
          polledCount,
          matchedCount,
          ignoredCount,
        },
      });
      if (polledCount > 0 || matchedCount > 0) {
        print(
          `Poll cycle complete: polled=${polledCount} matched=${matchedCount} ignored=${ignoredCount} cursor=${cursorIso}`,
          colors.dim,
        );
      }
    } catch (error) {
      lastError = String(error?.message || error || 'Unknown polling error');
      print(`Polling error: ${lastError}`, colors.red);
      if (
        !config.dataSourceId &&
        normalize(lastError).includes('multiple data sources are not supported')
      ) {
        print(
          'Hint: set NOTION_DATA_SOURCE_ID in .notion.local (example: collection://... id without the "collection://" prefix) and set NOTION_API_VERSION="2025-09-03".',
          colors.yellow,
        );
      }
      if (
        config.dataSourceId &&
        normalize(lastError).includes('invalid request url') &&
        normalize(config.apiVersion) !== '2025-09-03'
      ) {
        print('Hint: NOTION_DATA_SOURCE_ID requires NOTION_API_VERSION="2025-09-03".', colors.yellow);
      }
      await writeStateFile(config.stateFile, {
        startedAt,
        pid: process.pid,
        cursor: cursorIso,
        lastPollAt: pollStartedAt,
        lastError,
        running: true,
        baselineReady: true,
        databaseId: config.databaseId,
        dataSourceId: config.dataSourceId || null,
        triggerStatus: config.triggerStatus,
        ticketStatuses,
      });
    }

    if (stopping) break;
    await sleep(config.pollIntervalMs);
  }

  await writeStateFile(config.stateFile, {
    startedAt,
    pid: process.pid,
    cursor: cursorIso,
    lastPollAt: new Date().toISOString(),
    lastError: null,
    running: false,
    baselineReady: true,
    databaseId: config.databaseId,
    dataSourceId: config.dataSourceId || null,
    triggerStatus: config.triggerStatus,
    ticketStatuses,
  });
}

// NOTION_BRIDGE_LOG_FILE overrides the path; "off"/"false"/"none" disables it.
function resolveBridgeLogFile(config, envValues) {
  const raw = String(
    process.env.NOTION_BRIDGE_LOG_FILE || envValues.NOTION_BRIDGE_LOG_FILE || '',
  ).trim();
  if (['off', 'false', 'none', '0'].includes(normalize(raw))) return '';
  if (!raw) return path.join(path.dirname(config.stateFile), 'bridge.log');
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
}

async function main(argv = process.argv) {
  const args = parseArgs(argv);
  if (args.help || args.h || args._[0] === 'help') {
    printUsage();
    return 0;
  }

  const loadedEnv = await loadNotionEnvValues(args);
  const cleanupPageId = String(getOptionalArg(args, 'cleanup-page-id') || '').trim();
  if (cleanupPageId) {
    await runCleanupForPage(buildRuntimeConfig(args, loadedEnv.values, { cleanupOnly: true }), cleanupPageId);
    return 0;
  }
  const config = buildRuntimeConfig(args, loadedEnv.values);
  bridgeLogFile = resolveBridgeLogFile(config, loadedEnv.values);
  if (bridgeLogFile) {
    await fs.mkdir(path.dirname(bridgeLogFile), { recursive: true });
    appendBridgeLog(`--- bridge started (pid ${process.pid}) ---`);
  }
  config.gitlabProjectRef = await resolveGitlabProjectRef(config);
  if (!config.gitlabApiUrl) {
    config.gitlabApiUrl = 'https://gitlab.com/api/v4';
  }

  print(`notion token: ${maskSecret(config.token)} (masked)`, colors.dim);
  print(`workspace: ${process.cwd()}`, colors.dim);
  if (loadedEnv.source) {
    print(`notion env source: ${loadedEnv.source}`, colors.dim);
  }
  print(`api: ${config.apiUrl} (version ${config.apiVersion})`, colors.dim);
  print(`database: ${config.databaseId}`, colors.dim);
  if (config.dataSourceId) {
    print(`data source: ${config.dataSourceId}`, colors.dim);
  }
  print(`trigger status: ${formatStatusTriggers(config.statusTriggers)}`, colors.dim);
  if (config.assigneeIds.size > 0) {
    print(
      `assignee filter: [${Array.from(config.assigneeIds).join(', ')}]` +
        ` (property: ${config.assigneePropertyName || 'auto-detect people property'})`,
      colors.dim,
    );
  }
  if (config.routingKey) {
    print(
      `routing key filter: '${config.routingKey}' (property: ${config.routingKeyPropertyName || '(missing)'})`,
      colors.dim,
    );
  }
  print(`on-match command: ${config.onMatchCommand}`, colors.dim);
  print(`single-ticket mode: ${config.singleTicketMode ? 'ENABLED' : 'DISABLED'}`, colors.dim);
  print(
    `poll interval: ${Math.round(config.pollIntervalMs / 1000)}s page-size=${config.pageSize} dedupe=${Math.round(config.dedupeWindowMs / 1000)}s`,
    colors.dim,
  );
  print(
    `cleanup: ${config.cleanupOnStatus ? `enabled on status '${config.cleanupStatus || '(empty)'}'` : 'disabled'} (output dir: ${config.outputDir})`,
    colors.dim,
  );
  if (config.worktreeMode) {
    print(
      `worktree cleanup: map=${config.worktreeMapFile}, index=${config.activeTicketsFile}, auto-remove=${config.worktreeAutoRemoveOnCleanup ? 'yes' : 'no'}`,
      colors.dim,
    );
    print(
      `handoff alias cleanup: map=${config.handoffAliasMapFile}, index=${config.activeHandoffsFile}`,
      colors.dim,
    );
  }
  if (config.gitlabStatusSyncOnMerge) {
    print(
      `merge->notion sync: enabled target='${config.gitlabMergedNotionStatus}' target-branch='${config.gitlabTargetBranch}' interval=${Math.round(
        config.gitlabSyncIntervalMs / 1000,
      )}s (one-shot, never regresses status)`,
      colors.dim,
    );
    if (!config.gitlabToken || !config.gitlabProjectRef) {
      print(
        'merge->notion sync prerequisites missing: set GITLAB_TOKEN and GITLAB_PROJECT_ID (or make GITLAB_REMOTE resolvable).',
        colors.yellow,
      );
    }
  } else {
    print('merge->notion sync: disabled', colors.dim);
  }
  if (config.gitlabMrWatch) {
    print(
      `mr-watch: enabled review=${Math.round(config.gitlabMrWatchReviewIntervalMs / 1000)}s deploy=${Math.round(
        config.gitlabMrWatchDeployIntervalMs / 1000,
      )}s (fix threads, merge when approved, report deploy on the ticket)`,
      colors.dim,
    );
  } else {
    print('mr-watch: disabled', colors.dim);
  }
  if (config.slackReviewWatch) {
    print(
      `slack-review: enabled interval=${Math.round(config.slackReviewIntervalMs / 1000)}s (review MRs you are mentioned on, approve once every thread is resolved)`,
      colors.dim,
    );
  } else {
    print('slack-review: disabled', colors.dim);
  }
  if (config.gitlabReviewOnAssign) {
    print(
      `review-on-assign: enabled interval=${Math.round(config.gitlabSyncIntervalMs / 1000)}s` +
        (config.gitlabReviewAutoDispatch
          ? config.gitlabReviewAutoPublish
            ? ' (dispatch + auto-publish comments)'
            : ' (dispatch agent, comments stay manual)'
          : ' (writes @notion-review-<iid>.md; no auto comments)'),
      colors.dim,
    );
    if (!config.gitlabToken || !config.gitlabProjectRef) {
      print(
        'review-on-assign prerequisites missing: set GITLAB_TOKEN and GITLAB_PROJECT_ID (or make GITLAB_REMOTE resolvable).',
        colors.yellow,
      );
    }
  } else {
    print('review-on-assign: disabled', colors.dim);
  }
  print(`state file: ${config.stateFile}`, colors.dim);
  print(`log file: ${bridgeLogFile || 'disabled'}`, colors.dim);
  print(`mode: ${config.dryRun ? 'DRY-RUN' : 'APPLY'}`, config.dryRun ? colors.yellow : colors.green);

  process.on('SIGINT', () => {
    print('Received SIGINT, stopping polling bridge...', colors.yellow);
    stopping = true;
  });
  process.on('SIGTERM', () => {
    print('Received SIGTERM, stopping polling bridge...', colors.yellow);
    stopping = true;
  });

  await runPollingLoop(config);
  print('Polling bridge stopped.', colors.green);
  return 0;
}

// The same ids with and without dashes: intake records the id Notion returned (dashed), an MR
// found on GitLab carries the compact id from its ticket link.
export function pageIdVariants(pageId) {
  const compact = String(pageId || '').trim().replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(compact)) return [String(pageId || '').trim()].filter(Boolean);
  const dashed = `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
  return [dashed, compact];
}

// One-shot cleanup (`--cleanup-page-id`), the work the polling loop does when a ticket reaches
// NOTION_CLEANUP_STATUS. Needs no Notion access, so mr-watch runs it after it sets that status.
async function runCleanupForPage(config, pageId) {
  for (const id of pageIdVariants(pageId)) {
    const files = await cleanupTicketIntakeArtifacts(config, id);
    if (files.removedFiles > 0) print(`Removed ${files.removedFiles} intake file(s) for ${id}.`);
    const worktree = await cleanupTicketWorktreeTracking(config, id, config.cleanupStatus, '');
    if (worktree.removedWorktree) print(`Removed the ticket worktree for ${id}.`);
    if (worktree.removeError) print(`Ticket worktree kept for ${id}: ${worktree.removeError}`);
    const alias = await cleanupTicketRootHandoffAlias(config, id);
    if (alias.removedAliasFile) print(`Removed the root handoff alias for ${id}.`);
    if (alias.removeError) print(`Handoff alias cleanup warning for ${id}: ${alias.removeError}`);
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
