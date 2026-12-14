#!/usr/bin/env node
/**
 * GitLab MR review helper.
 *
 * - review: fetch MR + diff and write @notion-review-<iid>.md (same flow as ticket handoff)
 * - review-comment: post a GitLab note, or reply to / resolve a discussion
 * - review-run / --dispatch: write the handoff and run cursor-agent or Claude Code unattended
 */

import process from 'process';
import path from 'path';
import { spawn } from 'child_process';
import { constants as fsConstants } from 'fs';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';

const TOOLKIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_GIT_REMOTE = 'origin';
const DEFAULT_GITLAB_API_URL = 'https://gitlab.com/api/v4';
const DEFAULT_LOCAL_ENV_FILES = ['.notion.local', '.env.local', 'scripts/.notion.local'];
const DEFAULT_REVIEW_DIR = '.notion/reviews';
const DEFAULT_REVIEW_ALIAS_FILE = 'notion-review.md';
const DEFAULT_REVIEW_STATE_FILE = '.notion/review-state.json';
const DEFAULT_ACTIVE_REVIEWS_FILE = '.notion/active-reviews.md';
const DEFAULT_RULES_FILE = path.resolve(TOOLKIT_ROOT, 'scripts/notion-review-agent-rules.md');
const DEFAULT_AUTO_RULES_FILE = path.resolve(TOOLKIT_ROOT, 'scripts/notion-review-auto-agent-rules.md');
const DEFAULT_SKIP_OWN = true;
const DEFAULT_AGENT_MODEL = 'auto';
const DEFAULT_UNSET_CURSOR_API_KEY = true;
const DEFAULT_AGENT_HEADLESS_PRINT = true;
const DEFAULT_REVIEW_AGENT_COMMAND =
  '$HOME/.local/bin/cursor-agent --force --print --trust --approve-mcps --workspace "$PWD" "Read $GITLAB_REVIEW_HANDOFF_FILE and complete the unattended GitLab review. Follow the auto-review rules in that file, including the meetric-code-review skill they require. Post each real finding through GitLab MCP, or with notion-auto review-comment (node $GITLAB_REVIEW_TOOLKIT_BIN review-comment if notion-auto is missing). Do not wait for a human. Do not approve or merge."';
const REVIEW_AGENT_PROMPT =
  'Read $GITLAB_REVIEW_HANDOFF_FILE and complete the unattended GitLab review. Follow the auto-review rules in that file, including the meetric-code-review skill they require. Post each real finding through GitLab MCP, or with node $GITLAB_REVIEW_TOOLKIT_BIN review-comment. Do not wait for a human. Do not approve or merge.';
const DEFAULT_CLAUDE_REVIEW_AGENT_COMMAND = [
  `"$GITLAB_REVIEW_CLAUDE_BIN" -p "${REVIEW_AGENT_PROMPT}"`,
  '--allowedTools "Read" "Glob" "Grep" "Skill" "Task" "mcp__gitlab" "mcp__notion"',
  '"Bash(notion-auto review-comment:*)" "Bash(node $GITLAB_REVIEW_TOOLKIT_BIN review-comment:*)"',
  '"Bash(rm -f notion-review-*)"',
  '--disallowedTools "mcp__gitlab__accept_merge_request"',
].join(' ');
const REVIEW_AGENTS = new Set(['cursor', 'claude']);
const MAX_DIFF_CHARS = 60_000;
const MAX_FILE_DIFF_LINES = 200;
const MAX_FILES = 30;
const MAX_EXISTING_NOTES = 15;
const MAX_OWN_THREAD_NOTE_CHARS = 800;
const SKIP_DIFF_NAME_RE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|.*\.min\.(js|css)|.*\.map)$/i;

const DEFAULT_REVIEW_RULES = [
  'GitLab MR review rules (human-in-the-loop):',
  '- This file is read-once input for a review chat. Do not edit the review `.md`.',
  '- After this review handoff is consumed (read + context built), move the root alias out of the repo root: run `notion-auto consume notion-review-<iid>.md` on its own (it takes `notion-review.md` along when it is the same MR). Do not use `rm` or `git clean`. Leave `.notion/reviews/` archives alone.',
  '- Follow the `meetric-code-review` skill (`~/.claude/skills` or `~/.cursor/skills`). Where these rules and the skill disagree, the skill wins.',
  '- Do NOT post to GitLab until the user confirms the exact action.',
  '- Only comment when there is a real issue or a clearly better approach.',
  '- When asked to post: `notion-auto review-comment --mr-iid <iid> --body "<comment>"`',
  '- Optional inline: add `--path <file> --line <n>`.',
].join('\n');

const DEFAULT_AUTO_REVIEW_RULES = [
  'GitLab MR review rules (unattended auto-review):',
  '- This file is read-once input. Do not edit the review `.md`.',
  '- After the review is finished (findings posted, or none to post), delete the root alias: `notion-review-<iid>.md` and `notion-review.md` if it points at the same MR. Leave `.notion/reviews/` archives alone.',
  '- Complete the review now. Do not wait for a human.',
  '- Follow the `meetric-code-review` skill (`~/.claude/skills` or `~/.cursor/skills`) for the review method and comment style. Publishing is pre-authorized by GITLAB_REVIEW_AUTO_PUBLISH.',
  '- Do NOT approve, request changes, merge, or rubber-stamp.',
  '- Only post real issues or a clearly better approach.',
  '- Skip findings already covered by existing comments.',
  '- Post with `notion-auto review-comment --mr-iid <iid> --body "<comment>"`.',
  '- Optional inline: add `--path <file> --line <n>`.',
  '- End your final output with `REVIEW_RESULT: complete` or `REVIEW_RESULT: incomplete <reason>`.',
].join('\n');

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

function resolveEnvFileCandidate(baseDir, rawPath) {
  const normalizedPath = String(rawPath || '').trim();
  if (!normalizedPath) return '';
  if (path.isAbsolute(normalizedPath)) return normalizedPath;
  return path.resolve(baseDir, normalizedPath);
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
  const candidates = uniqueNonEmpty([explicit, fromEnv, ...workspaceDefaults, ...rootDefaults]);
  const keys = [
    'GITLAB_TOKEN',
    'GITLAB_PROJECT_ID',
    'GITLAB_API_URL',
    'GITLAB_REMOTE',
    'GITLAB_REVIEW_USER_ID',
    'GITLAB_REVIEW_SKIP_OWN',
    'GITLAB_REVIEW_AUTO_DISPATCH',
    'GITLAB_REVIEW_AUTO_PUBLISH',
    'GITLAB_REVIEW_AGENT',
    'GITLAB_REVIEW_AGENT_COMMAND',
    'GITLAB_REVIEW_AGENT_MODEL',
    'GITLAB_REVIEW_CLAUDE_BIN',
    'GITLAB_REVIEW_RULES_FILE',
    'GITLAB_REVIEW_AUTO_RULES_FILE',
    'NOTION_AGENT_COMMAND',
    'NOTION_AGENT_MODEL',
    'NOTION_AGENT_UNSET_CURSOR_API_KEY',
    'NOTION_AGENT_HEADLESS_PRINT',
    'NOTION_AGENT_GIT_REMOTE',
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
      if (values[key] || !parsed[key]) continue;
      values[key] = String(parsed[key] || '').trim();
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
  return payload;
}

function slugify(value, maxLen = 40) {
  const slug = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  return slug || 'mr';
}

function parseMrRef(rawIid, rawUrl) {
  const iidRaw = String(rawIid || '').trim();
  if (iidRaw && /^\d+$/.test(iidRaw)) {
    return { iid: Number(iidRaw), projectPath: '', url: '' };
  }
  const url = String(rawUrl || iidRaw || '').trim();
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/\/(?:-\/)?merge_requests\/(\d+)/);
    if (!match) return null;
    const projectPath = parsed.pathname
      .replace(/\/-\/merge_requests\/\d+.*$/, '')
      .replace(/\/merge_requests\/\d+.*$/, '')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
    return { iid: Number(match[1]), projectPath, url };
  } catch {
    return null;
  }
}

function shouldSkipDiffPath(filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return true;
  return SKIP_DIFF_NAME_RE.test(raw);
}

function truncateDiff(diffText) {
  const lines = String(diffText || '').split(/\r?\n/);
  if (lines.length <= MAX_FILE_DIFF_LINES) return String(diffText || '');
  return `${lines.slice(0, MAX_FILE_DIFF_LINES).join('\n')}\n… (diff truncated)`;
}

async function fetchMrDiffs(config, projectRef, iid) {
  try {
    const diffs = await gitlabRequest(
      config,
      `/projects/${projectRef}/merge_requests/${iid}/diffs?per_page=100`,
    );
    return Array.isArray(diffs) ? diffs : [];
  } catch {
    const payload = await gitlabRequest(
      config,
      `/projects/${projectRef}/merge_requests/${iid}/changes`,
    );
    return Array.isArray(payload?.changes) ? payload.changes : [];
  }
}

function formatDiffs(changes) {
  const files = [];
  let used = 0;
  for (const change of Array.isArray(changes) ? changes : []) {
    const filePath = String(change?.new_path || change?.old_path || '').trim();
    if (!filePath || shouldSkipDiffPath(filePath)) continue;
    const header = change?.deleted_file
      ? `### ${filePath} (deleted)`
      : change?.new_file
        ? `### ${filePath} (new)`
        : `### ${filePath}`;
    const diff = truncateDiff(change?.diff || '');
    const block = `${header}\n\n\`\`\`diff\n${diff || '(no textual diff)'}\n\`\`\`\n`;
    if (files.length >= MAX_FILES || used + block.length > MAX_DIFF_CHARS) {
      files.push('_Additional files omitted from this handoff. Inspect the MR in GitLab if needed._');
      break;
    }
    files.push(block);
    used += block.length;
  }
  return files.length > 0 ? files.join('\n') : '_No textual diffs returned._';
}

function formatExistingNotes(notes) {
  const entries = (Array.isArray(notes) ? notes : [])
    .filter((note) => note && !note.system)
    .slice(0, MAX_EXISTING_NOTES);
  if (entries.length === 0) return '_No existing reviewer comments._';
  return entries
    .map((note) => {
      const author = String(note?.author?.username || note?.author?.name || 'unknown');
      const created = String(note?.created_at || '').trim() || 'unknown-time';
      const body = String(note?.body || '').trim().slice(0, 500) || '(empty)';
      return `- [${created}] @${author}: ${body.replace(/\s+/g, ' ')}`;
    })
    .join('\n');
}

// Unresolved discussions started by the token owner: what a re-review has to follow up on.
async function fetchOwnOpenThreads(config, projectRef, iid) {
  const [me, discussions] = await Promise.all([
    gitlabRequest(config, '/user'),
    gitlabRequest(config, `/projects/${projectRef}/merge_requests/${iid}/discussions?per_page=100`),
  ]);
  const meId = Number(me?.id || 0);
  return (Array.isArray(discussions) ? discussions : [])
    .map((discussion) => ({
      id: String(discussion?.id || ''),
      notes: (discussion?.notes || []).filter((note) => !note.system),
    }))
    .filter((thread) => {
      const resolvable = thread.notes.filter((note) => note.resolvable);
      return (
        thread.notes.length > 0 &&
        Number(thread.notes[0].author?.id) === meId &&
        resolvable.length > 0 &&
        !resolvable.every((note) => note.resolved)
      );
    });
}

function formatOwnThreads(threads) {
  if (threads.length === 0) return '_You have no open threads on this MR._';
  return threads
    .map((thread) => {
      const position = thread.notes[0]?.position || null;
      const where = position
        ? ` (\`${position.new_path || position.old_path}\`${position.new_line || position.old_line ? `:${position.new_line || position.old_line}` : ''})`
        : '';
      const notes = thread.notes.map((note) => {
        const author = String(note?.author?.username || 'unknown');
        const body = String(note?.body || '').trim().slice(0, MAX_OWN_THREAD_NOTE_CHARS) || '(empty)';
        return `- [${String(note?.created_at || '')}] @${author}: ${body.replace(/\s+/g, ' ')}`;
      });
      return [`### Thread \`${thread.id}\`${where}`, '', ...notes].join('\n');
    })
    .join('\n\n');
}

async function readRulesText(rulesFile, fallback = DEFAULT_REVIEW_RULES) {
  try {
    const text = await fs.readFile(rulesFile, 'utf8');
    return String(text || '').trim() || fallback;
  } catch {
    return fallback;
  }
}

function commandStartsWithCursorAgent(raw) {
  const trimmed = String(raw || '').trim();
  if (/^cursor\s+agent(?:\s|$)/i.test(trimmed)) return true;
  if (/^\$HOME\/\.local\/bin\/cursor-agent(?:\s|$)/.test(trimmed)) return true;
  const firstToken = trimmed.match(/^[^\s]+/);
  return Boolean(firstToken && /cursor-agent$/i.test(firstToken[0]));
}

function injectCursorAgentFlagIfNeeded(command, flagName, flagValue) {
  const raw = String(command || '').trim();
  const value = String(flagValue || '').trim();
  if (!raw || !value) return raw;
  if (!commandStartsWithCursorAgent(raw)) return raw;
  const flagPattern = new RegExp(`(^|\\s)--${flagName}(\\s|=)`);
  if (flagPattern.test(raw)) return raw;
  const safeValue = value.replace(/"/g, '\\"');
  const firstSpace = raw.search(/\s/);
  if (firstSpace === -1) return `${raw} --${flagName} "${safeValue}"`;
  const bin = raw.slice(0, firstSpace);
  const rest = raw.slice(firstSpace + 1).trimStart();
  return `${bin} --${flagName} "${safeValue}" ${rest}`;
}

function injectBooleanCursorAgentFlagIfNeeded(command, flagName) {
  const raw = String(command || '').trim();
  if (!raw || !commandStartsWithCursorAgent(raw)) return raw;
  const flagPattern = new RegExp(`(^|\\s)--${flagName}(\\s|=|$)`);
  if (flagPattern.test(raw)) return raw;
  const firstSpace = raw.search(/\s/);
  if (firstSpace === -1) return `${raw} --${flagName}`;
  const bin = raw.slice(0, firstSpace);
  const rest = raw.slice(firstSpace + 1).trimStart();
  return `${bin} --${flagName} ${rest}`;
}

function injectModelFlagIfNeeded(command, model) {
  const normalized = normalize(model);
  if (!normalized || normalized === 'inherit') return String(command || '').trim();
  return injectCursorAgentFlagIfNeeded(command, 'model', model);
}

function adaptCursorAgentCommandForHeadless(command, headless) {
  let raw = String(command || '').trim();
  if (headless) {
    return injectBooleanCursorAgentFlagIfNeeded(raw, 'print');
  }
  const before = raw;
  raw = raw.replace(/\s--print\b/g, '');
  raw = raw.replace(/\s--trust\b/g, '');
  raw = raw.replace(/\s--stream-partial-output\b/g, '');
  return raw.replace(/\s{2,}/g, ' ').trim() || before;
}

function buildCursorAgentChildEnv(config, extra = {}) {
  const env = { ...process.env, ...extra };
  if (config.unsetCursorApiKey) delete env.CURSOR_API_KEY;
  return env;
}

function ensureTrailingNewline(text) {
  const raw = String(text || '');
  return raw.endsWith('\n') ? raw : `${raw}\n`;
}

function repoRelative(workspace, absolutePath) {
  return path.relative(workspace, absolutePath).split(path.sep).join('/');
}

function extractNotionUrl(description) {
  const text = String(description || '');
  const match = text.match(/https?:\/\/(?:www\.)?notion\.so\/[^\s)]+/i);
  return match ? match[0] : '';
}

function buildReviewHandoff({
  mr,
  iid,
  diffsText,
  notesText,
  rulesText,
  archivePath,
  aliasPath,
  workspace,
  autoPublish,
  toolkitBin,
  reReview = false,
  ownThreadsText = '',
}) {
  const title = String(mr?.title || `MR !${iid}`).trim();
  const url = String(mr?.web_url || '').trim();
  const author = String(mr?.author?.username || mr?.author?.name || 'unknown').trim();
  const source = String(mr?.source_branch || '').trim();
  const target = String(mr?.target_branch || '').trim();
  const sha = String(mr?.sha || mr?.diff_refs?.head_sha || '').trim();
  const description = String(mr?.description || '').trim() || '_No MR description._';
  const notionUrl = extractNotionUrl(description);
  const commentCmd = `notion-auto review-comment --workspace "${workspace}" --mr-iid ${iid}`;
  const fallbackCmd = `node "${toolkitBin}" review-comment --workspace "${workspace}" --mr-iid ${iid}`;

  const intro = autoPublish
    ? [
        'Unattended review. Do not mix this with a ticket implementation chat.',
        '',
        'HARD STOP:',
        '1) Follow the `meetric-code-review` skill as described in the review rules below.',
        '2) Find only real issues, verified by the skill\'s skeptic pass.',
        '3) Post each finding now (publishing is pre-authorized). Do not wait.',
        '4) Do not approve, merge, or post praise / LGTM.',
        '5) When finished (posted or nothing to post), delete root aliases `notion-review-<iid>.md` and `notion-review.md` if it points at this MR. Leave `.notion/reviews/` archives alone.',
        '6) End your final output with exactly one line: `REVIEW_RESULT: complete` when every step the skill requires ran (whether or not you posted anything), or `REVIEW_RESULT: incomplete <reason>` when anything was missing or failed. Automation approves the MR only after a complete review.',
      ]
    : [
        'Open a **new** Cursor Agent chat and attach this file (`@` it). Do not mix this review with a ticket implementation chat.',
        '',
        'HARD STOP:',
        '1) Follow the `meetric-code-review` skill as described in the review rules below.',
        '2) Use the MR URL above as the skill\'s input. The description, comments, and diff below are a starting point only.',
        '3) Answer the user\'s questions about the review.',
        '4) Do not post, reply, resolve, or approve until the user confirms the exact action.',
        `5) After this handoff is consumed (read + context built), run \`notion-auto consume "${path.join(workspace, aliasPath)}"\` on its own. It moves this file (and notion-review.md when it is the same MR) to the system trash, where it can be restored. Do not use rm or git clean. If it fails, say so in one line and continue. Remaining root \`notion-review-*.md\` files mean unconsumed reviews.`,
      ];

  const reReviewSection = reReview
    ? [
        '## Re-review',
        '',
        'You reviewed this MR before. The author has since pushed, answered your threads, or asked you to look again.',
        '',
        '1) For each of your open threads below, check it against the current head:',
        '   - Fixed, or the author\'s answer settles it: reply with one plain sentence saying what you checked, and resolve the thread:',
        `     \`${commentCmd} --discussion-id <thread id> --resolve true --body "<reply>"\``,
        '   - Not fixed, or the answer does not settle it: reply with what is still wrong and leave the thread open:',
        `     \`${commentCmd} --discussion-id <thread id> --body "<reply>"\``,
        '2) Review what changed since your last review for new real issues, and post them as new findings.',
        '3) Never reply to or resolve threads started by someone else.',
        '',
        '### Your open threads',
        '',
        ownThreadsText,
        '',
      ]
    : [];

  const postingSection = autoPublish
    ? [
        '## Post findings now',
        '',
        'Auto-publish is authorized. One finding per command:',
        '',
        '```bash',
        `${commentCmd} --body "<finding>"`,
        `${commentCmd} --path src/file.ts --line 42 --body "<finding>"`,
        `# fallback: ${fallbackCmd} --body "<finding>"`,
        '```',
        '',
      ]
    : [
        '## When the user asks to post a comment',
        '',
        '```bash',
        `${commentCmd} --body "<agreed comment>"`,
        '# optional inline:',
        `# ${commentCmd} --path src/file.ts --line 42 --body "<agreed comment>"`,
        '```',
        '',
      ];

  return [
    autoPublish ? '# Cursor Agent — unattended GitLab MR review' : '# Cursor IDE Agent — GitLab MR review',
    '',
    `- **MR:** !${iid} ${title}`,
    `- **URL:** ${url || '(none)'}`,
    `- **Author:** @${author}`,
    `- **Branches:** \`${source}\` → \`${target}\``,
    `- **Head SHA:** \`${sha || '(unknown)'}\``,
    `- **This file:** \`${aliasPath}\``,
    `- **Archive:** \`${archivePath}\``,
    notionUrl ? `- **Notion ticket:** ${notionUrl}` : '- **Notion ticket:** _(not found in MR description)_',
    `- **Mode:** ${autoPublish ? 'unattended auto-publish' : 'human-in-the-loop'}${reReview ? ' (re-review)' : ''}`,
    '',
    ...intro,
    '',
    '---',
    '',
    ...reReviewSection,
    '## Review rules',
    '',
    rulesText.trim(),
    '',
    '## MR description',
    '',
    description,
    '',
    '## Existing comments',
    '',
    notesText,
    '',
    '## Diff',
    '',
    diffsText,
    '',
    ...postingSection,
  ].join('\n');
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

async function writeActiveReviewsIndex(rootWorkspace, state) {
  const indexPath = path.join(rootWorkspace, DEFAULT_ACTIVE_REVIEWS_FILE);
  const handoffs = state?.handoffs && typeof state.handoffs === 'object' ? state.handoffs : {};
  const rows = Object.entries(handoffs)
    .map(([iid, entry]) => ({
      iid,
      title: String(entry?.title || '').trim(),
      aliasFile: String(entry?.aliasFile || '').trim(),
      url: String(entry?.url || '').trim(),
      updatedAt: String(entry?.updatedAt || '').trim(),
    }))
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  const body = [
    '# Active GitLab MR reviews',
    '',
    `Updated: ${new Date().toISOString()}`,
    '',
    rows.length === 0
      ? '_No active review handoffs._'
      : '| MR | Alias | Title |',
    ...(rows.length === 0 ? [] : ['|---|---|---|']),
    ...rows.map(
      (row) =>
        `| !${row.iid} | \`${row.aliasFile || '(none)'}\` | ${row.title || row.url || ''} |`,
    ),
    '',
  ].join('\n');
  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  await fs.writeFile(indexPath, ensureTrailingNewline(body), 'utf8');
  return indexPath;
}

function printUsage(mode) {
  print('');
  const titles = {
    comment: 'notion review-comment',
    run: 'notion review-run',
    review: 'notion review',
  };
  print(titles[mode] || titles.review, colors.cyan);
  print('');
  if (mode === 'comment') {
    print('Usage:');
    print('  notion-auto review-comment --mr-iid <id> --body "<comment>"');
    print('');
    print('Options:');
    print('  --workspace <path>');
    print('  --mr-iid <id> | --mr-url <url>');
    print('  --body "<markdown comment>"');
    print('  --path <file> --line <n>   (inline discussion when possible)');
    print('  --discussion-id <id>       (reply in an existing thread)');
    print('  --resolve true             (with --discussion-id: resolve the thread after the reply)');
    print('  --dry-run true|false');
    print('');
  } else if (mode === 'run') {
    print('Usage:');
    print('  notion-auto review-run --mr-iid <id>');
    print('  notion-auto review-run --mr-url https://gitlab.com/group/proj/-/merge_requests/42');
    print('');
    print('Writes a review handoff and starts cursor-agent. With --auto-publish the agent posts findings.');
    print('');
    print('Options:');
    print('  --workspace <path>');
    print('  --mr-iid <id> | --mr-url <url>');
    print('  --auto-publish true|false');
    print('  --re-review true|false     (follow up on your open threads instead of a first review)');
    print('  --agent cursor|claude (default GITLAB_REVIEW_AGENT or cursor)');
    print('  --background true|false');
    print('  --dry-run true|false');
    print('');
  } else {
    print('Usage:');
    print('  notion-auto review --mr-iid <id>');
    print('  notion-auto review --mr-url https://gitlab.com/group/proj/-/merge_requests/42');
    print('');
    print('Writes a review handoff. Open a new Cursor chat and attach @notion-review-<iid>.md');
    print('Do not post GitLab comments until the user asks (then use review-comment).');
    print('Use review-run to dispatch cursor-agent automatically.');
    print('');
    print('Options:');
    print('  --workspace <path>');
    print('  --mr-iid <id>');
    print('  --mr-url <url>');
    print('  --force true|false');
    print('  --dry-run true|false');
    print('');
  }
}

async function resolveProjectRef(config, remoteUrl, urlProjectPath) {
  if (urlProjectPath) return encodeURIComponent(urlProjectPath);
  if (config.gitlabProjectId) return config.gitlabProjectId;
  const inferred = parseGitlabProjectPath(remoteUrl);
  if (!inferred) fail('Could not infer GitLab project. Set GITLAB_PROJECT_ID or pass --mr-url.');
  return encodeURIComponent(inferred);
}

async function postReviewComment(config, projectRef, iid, { body, filePath, line, discussionId, resolve, dryRun }) {
  const text = String(body || '').trim();
  if (!text && !(discussionId && resolve)) fail('Comment body is required (--body).');
  if (resolve && !discussionId) fail('--resolve needs --discussion-id <thread id>.');
  const lower = text.toLowerCase();
  if (/^(lgtm|looks good|nice work|approved?)\b/.test(lower) && text.length < 40) {
    fail('Refusing to post an approval-only comment. Write a specific finding or skip.');
  }

  if (dryRun) {
    const target = discussionId ? ` thread ${discussionId}${resolve ? ' (resolve)' : ''}` : filePath ? ` ${filePath}:${line || ''}` : '';
    print(`[dry-run] would post on !${iid}${target}:`, colors.yellow);
    if (text) print(text, colors.dim);
    return { posted: false, dryRun: true };
  }

  if (discussionId) {
    const discussionPath = `/projects/${projectRef}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}`;
    if (text) {
      await gitlabRequest(config, `${discussionPath}/notes`, { method: 'POST', body: { body: text } });
    }
    if (resolve) await gitlabRequest(config, `${discussionPath}?resolved=true`, { method: 'PUT' });
    return { posted: Boolean(text), reply: true, resolved: Boolean(resolve) };
  }

  const mr = await gitlabRequest(config, `/projects/${projectRef}/merge_requests/${iid}`);
  const diffRefs = mr?.diff_refs || {};
  if (filePath && Number(line) > 0 && diffRefs.base_sha && diffRefs.head_sha) {
    try {
      const created = await gitlabRequest(
        config,
        `/projects/${projectRef}/merge_requests/${iid}/discussions`,
        {
          method: 'POST',
          body: {
            body: text,
            position: {
              base_sha: diffRefs.base_sha,
              start_sha: diffRefs.start_sha || diffRefs.base_sha,
              head_sha: diffRefs.head_sha,
              old_path: filePath,
              new_path: filePath,
              position_type: 'text',
              new_line: Number(line),
            },
          },
        },
      );
      return { posted: true, inline: true, url: created?.notes?.[0]?.web_url || mr.web_url };
    } catch (error) {
      print(`Inline comment failed (${error?.message || error}); posting a general note.`, colors.yellow);
    }
  }

  const prefixed = filePath ? `\`${filePath}\`${line ? `:${line}` : ''}\n\n${text}` : text;
  const note = await gitlabRequest(config, `/projects/${projectRef}/merge_requests/${iid}/notes`, {
    method: 'POST',
    body: { body: prefixed },
  });
  return { posted: true, inline: false, url: note?.web_url || mr.web_url };
}

async function writeReviewHandoff(config, projectRef, iid) {
  const mr = await gitlabRequest(config, `/projects/${projectRef}/merge_requests/${iid}`);
  if (mr?.draft || mr?.work_in_progress) {
    fail(`MR !${iid} is a draft. Mark it ready before writing a review handoff.`);
  }
  if (config.skipOwn && config.reviewerUserId && Number(mr?.author?.id) === Number(config.reviewerUserId)) {
    fail(`Skipping own MR !${iid} (set GITLAB_REVIEW_SKIP_OWN=false to override).`);
  }

  const [changes, notes, rulesText, ownThreads] = await Promise.all([
    fetchMrDiffs(config, projectRef, iid),
    gitlabRequest(
      config,
      `/projects/${projectRef}/merge_requests/${iid}/notes?sort=asc&per_page=50`,
    ).catch(() => []),
    readRulesText(
      config.autoPublish ? config.autoRulesFile : config.rulesFile,
      config.autoPublish ? DEFAULT_AUTO_REVIEW_RULES : DEFAULT_REVIEW_RULES,
    ),
    config.reReview ? fetchOwnOpenThreads(config, projectRef, iid) : Promise.resolve([]),
  ]);

  const title = String(mr?.title || `MR !${iid}`).trim();
  const slug = slugify(title);
  const reviewDir = path.join(config.rootWorkspace, DEFAULT_REVIEW_DIR);
  await fs.mkdir(reviewDir, { recursive: true });
  const archivePath = path.join(reviewDir, `${iid}-${slug}.review.md`);
  const aliasName = `notion-review-${iid}.md`;
  const aliasPath = path.join(config.rootWorkspace, aliasName);
  const stableAliasPath = path.join(config.rootWorkspace, DEFAULT_REVIEW_ALIAS_FILE);

  const body = buildReviewHandoff({
    mr,
    iid,
    diffsText: formatDiffs(changes),
    notesText: formatExistingNotes(notes),
    rulesText,
    archivePath: repoRelative(config.rootWorkspace, archivePath),
    aliasPath: aliasName,
    workspace: config.rootWorkspace,
    autoPublish: config.autoPublish,
    toolkitBin: path.resolve(TOOLKIT_ROOT, 'bin/notion-auto.js'),
    reReview: config.reReview,
    ownThreadsText: formatOwnThreads(ownThreads),
  });

  if (config.dryRun) {
    print(`[dry-run] would write ${aliasName}`, colors.yellow);
    print(`[dry-run] archive ${repoRelative(config.rootWorkspace, archivePath)}`, colors.dim);
    return {
      dryRun: true,
      iid,
      title,
      url: String(mr?.web_url || ''),
      aliasFile: aliasName,
      aliasPath,
      archivePath,
    };
  }

  await fs.writeFile(archivePath, ensureTrailingNewline(body), 'utf8');
  await fs.writeFile(aliasPath, ensureTrailingNewline(body), 'utf8');
  await fs.writeFile(stableAliasPath, ensureTrailingNewline(body), 'utf8');

  const statePath = path.join(config.rootWorkspace, DEFAULT_REVIEW_STATE_FILE);
  const state = await readJsonFileSafe(statePath, { knownMrIids: [], handoffs: {} });
  const known = new Set((state.knownMrIids || []).map((value) => String(value)));
  known.add(String(iid));
  const handoffs = state.handoffs && typeof state.handoffs === 'object' ? state.handoffs : {};
  handoffs[String(iid)] = {
    title,
    url: String(mr?.web_url || ''),
    aliasFile: aliasName,
    archivePath: repoRelative(config.rootWorkspace, archivePath),
    updatedAt: new Date().toISOString(),
  };
  const nextState = {
    ...state,
    knownMrIids: [...known],
    handoffs,
    updatedAt: new Date().toISOString(),
  };
  await writeJsonFile(statePath, nextState);
  await writeActiveReviewsIndex(config.rootWorkspace, nextState);

  return {
    dryRun: false,
    iid,
    title,
    url: String(mr?.web_url || ''),
    aliasFile: aliasName,
    aliasPath,
    archivePath,
    stableAliasPath,
  };
}

async function resolveGitlabConfig(args, workspace) {
  try {
    process.chdir(workspace);
  } catch {
    fail(`Workspace path is not accessible: ${workspace}`);
  }
  const rootWorkspace = await resolveRootWorkspaceFromGitOrCwd(process.cwd());
  const loadedEnv = await loadLocalEnvValues(args, process.cwd(), rootWorkspace);
  const reviewAgent =
    normalize(
      getOptionalArg(
        args,
        'agent',
        process.env.GITLAB_REVIEW_AGENT || loadedEnv.values.GITLAB_REVIEW_AGENT || 'cursor',
      ),
    ) || 'cursor';
  if (!REVIEW_AGENTS.has(reviewAgent)) {
    fail(`GITLAB_REVIEW_AGENT must be "cursor" or "claude" (got "${reviewAgent}").`);
  }
  const remote = getOptionalArg(
    args,
    'remote',
    process.env.GITLAB_REMOTE ||
      loadedEnv.values.GITLAB_REMOTE ||
      process.env.NOTION_AGENT_GIT_REMOTE ||
      loadedEnv.values.NOTION_AGENT_GIT_REMOTE ||
      DEFAULT_GIT_REMOTE,
  );
  let remoteUrl = '';
  try {
    const result = await runCommandCapture('git', ['remote', 'get-url', remote], {
      cwd: rootWorkspace,
    });
    remoteUrl = String(result.stdout || '').trim();
  } catch {
    remoteUrl = '';
  }

  const gitlabToken = String(process.env.GITLAB_TOKEN || loadedEnv.values.GITLAB_TOKEN || '').trim();
  if (!gitlabToken) fail('GITLAB_TOKEN is required for MR review.');

  return {
    workspace: process.cwd(),
    rootWorkspace,
    envSource: loadedEnv.source,
    remote,
    gitlabToken,
    gitlabProjectId: String(
      process.env.GITLAB_PROJECT_ID || loadedEnv.values.GITLAB_PROJECT_ID || '',
    ).trim(),
    gitlabApiUrl: String(
      process.env.GITLAB_API_URL || loadedEnv.values.GITLAB_API_URL || inferGitlabApiUrl(remoteUrl),
    ).trim() || inferGitlabApiUrl(remoteUrl),
    reviewerUserId: Number(
      getOptionalArg(args, 'review-user-id', process.env.GITLAB_REVIEW_USER_ID || loadedEnv.values.GITLAB_REVIEW_USER_ID || ''),
    ) || 0,
    skipOwn: parseBoolean(
      getOptionalArg(
        args,
        'skip-own',
        process.env.GITLAB_REVIEW_SKIP_OWN || loadedEnv.values.GITLAB_REVIEW_SKIP_OWN || String(DEFAULT_SKIP_OWN),
      ),
      DEFAULT_SKIP_OWN,
    ),
    rulesFile: getOptionalArg(
      args,
      'rules-file',
      process.env.GITLAB_REVIEW_RULES_FILE || loadedEnv.values.GITLAB_REVIEW_RULES_FILE || DEFAULT_RULES_FILE,
    ),
    autoRulesFile: getOptionalArg(
      args,
      'auto-rules-file',
      process.env.GITLAB_REVIEW_AUTO_RULES_FILE ||
        loadedEnv.values.GITLAB_REVIEW_AUTO_RULES_FILE ||
        DEFAULT_AUTO_RULES_FILE,
    ),
    dispatch: parseBoolean(getOptionalArg(args, 'dispatch', 'false'), false) || Boolean(args.dispatch),
    autoPublishRaw: getOptionalArg(
      args,
      'auto-publish',
      process.env.GITLAB_REVIEW_AUTO_PUBLISH || loadedEnv.values.GITLAB_REVIEW_AUTO_PUBLISH || '',
    ),
    background: parseBoolean(getOptionalArg(args, 'background', 'false'), false),
    reReview: parseBoolean(getOptionalArg(args, 're-review', 'false'), false),
    reviewAgent,
    agentCommand: getOptionalArg(
      args,
      'agent-command',
      process.env.GITLAB_REVIEW_AGENT_COMMAND ||
        loadedEnv.values.GITLAB_REVIEW_AGENT_COMMAND ||
        (reviewAgent === 'claude' ? DEFAULT_CLAUDE_REVIEW_AGENT_COMMAND : DEFAULT_REVIEW_AGENT_COMMAND),
    ),
    claudeBin: String(
      process.env.GITLAB_REVIEW_CLAUDE_BIN || loadedEnv.values.GITLAB_REVIEW_CLAUDE_BIN || '',
    ).trim(),
    agentModel: getOptionalArg(
      args,
      'agent-model',
      process.env.GITLAB_REVIEW_AGENT_MODEL ||
        loadedEnv.values.GITLAB_REVIEW_AGENT_MODEL ||
        process.env.NOTION_AGENT_MODEL ||
        loadedEnv.values.NOTION_AGENT_MODEL ||
        DEFAULT_AGENT_MODEL,
    ),
    unsetCursorApiKey: parseBoolean(
      getOptionalArg(
        args,
        'unset-cursor-api-key',
        process.env.NOTION_AGENT_UNSET_CURSOR_API_KEY ||
          loadedEnv.values.NOTION_AGENT_UNSET_CURSOR_API_KEY ||
          String(DEFAULT_UNSET_CURSOR_API_KEY),
      ),
      DEFAULT_UNSET_CURSOR_API_KEY,
    ),
    agentHeadlessPrint: parseBoolean(
      getOptionalArg(
        args,
        'agent-headless-print',
        process.env.NOTION_AGENT_HEADLESS_PRINT ||
          loadedEnv.values.NOTION_AGENT_HEADLESS_PRINT ||
          String(DEFAULT_AGENT_HEADLESS_PRINT),
      ),
      DEFAULT_AGENT_HEADLESS_PRINT,
    ),
    dryRun: parseBoolean(getOptionalArg(args, 'dry-run', 'false'), false),
    force: parseBoolean(getOptionalArg(args, 'force', 'false'), false),
    remoteUrl,
  };
}

async function resolveCursorAgentCommand(configuredCommand) {
  let command = String(configuredCommand || '').trim();
  if (!command.includes('$HOME/.local/bin/cursor-agent')) return command;
  const homeBin = path.join(process.env.HOME || '', '.local/bin/cursor-agent');
  try {
    await fs.access(homeBin);
    return command;
  } catch {
    print(
      'cursor-agent not found at $HOME/.local/bin/cursor-agent; using cursor-agent from PATH.',
      colors.yellow,
    );
    return command.replace(/\$HOME\/\.local\/bin\/cursor-agent/g, 'cursor-agent');
  }
}

async function isExecutableFile(filePath) {
  try {
    await fs.access(filePath, fsConstants.X_OK);
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function compareVersionsDesc(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function resolveClaudeBinary(configured) {
  if (configured) return (await isExecutableFile(configured)) ? configured : '';
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'claude');
    if (await isExecutableFile(candidate)) return candidate;
  }
  const home = process.env.HOME || '';
  for (const candidate of [path.join(home, '.local/bin/claude'), path.join(home, '.claude/local/claude')]) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  for (const extRoot of ['.cursor/extensions', '.vscode/extensions']) {
    let names = [];
    try {
      names = await fs.readdir(path.join(home, extRoot));
    } catch {
      continue;
    }
    const versions = names
      .map((name) => ({ name, version: name.match(/^anthropic\.claude-code-(\d+(?:\.\d+)*)/)?.[1] }))
      .filter((entry) => entry.version)
      .sort((a, b) => compareVersionsDesc(a.version, b.version));
    for (const entry of versions) {
      const candidate = path.join(home, extRoot, entry.name, 'resources/native-binary/claude');
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return '';
}

async function dispatchReviewAgent(config, files) {
  const configuredCommand = await resolveCursorAgentCommand(config.agentCommand);
  if (!configuredCommand) {
    fail(
      'Dispatch requested but GITLAB_REVIEW_AGENT_COMMAND is empty. Set it in .notion.local or pass --agent-command.',
    );
  }

  let claudeBin = '';
  if (configuredCommand.includes('$GITLAB_REVIEW_CLAUDE_BIN')) {
    claudeBin = await resolveClaudeBinary(config.claudeBin);
    if (!claudeBin) {
      fail(
        'Claude Code binary not found. Install the Claude Code CLI or extension, or set GITLAB_REVIEW_CLAUDE_BIN in .notion.local.',
      );
    }
    print(`Claude Code binary: ${claudeBin}`, colors.dim);
  }

  let command = injectModelFlagIfNeeded(configuredCommand, config.agentModel);
  command = adaptCursorAgentCommandForHeadless(command, config.agentHeadlessPrint);
  command = injectBooleanCursorAgentFlagIfNeeded(command, 'force');
  command = injectBooleanCursorAgentFlagIfNeeded(command, 'trust');

  const env = buildCursorAgentChildEnv(config, {
    GITLAB_REVIEW_HANDOFF_FILE: files.aliasFile,
    GITLAB_REVIEW_ALIAS_FILE: files.aliasFile,
    GITLAB_REVIEW_ARCHIVE_FILE: repoRelative(config.rootWorkspace, files.archivePath),
    GITLAB_REVIEW_MR_IID: String(files.iid),
    GITLAB_REVIEW_MR_URL: String(files.url || ''),
    GITLAB_REVIEW_TOOLKIT_BIN: path.resolve(TOOLKIT_ROOT, 'bin/notion-auto.js'),
    GITLAB_REVIEW_AUTO_PUBLISH: config.autoPublish ? 'true' : 'false',
    ...(claudeBin ? { GITLAB_REVIEW_CLAUDE_BIN: claudeBin } : {}),
  });

  if (config.unsetCursorApiKey && String(process.env.CURSOR_API_KEY || '').trim()) {
    print(
      'NOTION_AGENT_UNSET_CURSOR_API_KEY: omitting CURSOR_API_KEY for cursor-agent (use login session).',
      colors.dim,
    );
  }
  if (config.agentModel && commandStartsWithCursorAgent(command)) {
    print(`Agent model: ${config.agentModel}`, colors.dim);
  }
  print(`Dispatching review agent: ${command}`, colors.cyan);

  if (config.background) {
    const logPath = path.join(config.rootWorkspace, DEFAULT_REVIEW_DIR, `${files.iid}.agent.log`);
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    const logFile = await fs.open(logPath, 'a');
    const child = spawn('bash', ['-lc', command], {
      cwd: config.rootWorkspace,
      env,
      detached: true,
      stdio: ['ignore', logFile.fd, logFile.fd],
    });
    child.unref();
    await logFile.close();
    print(`Review agent started in background. Log: ${repoRelative(config.rootWorkspace, logPath)}`, colors.green);
    return { background: true, logPath, pid: child.pid };
  }

  await new Promise((resolve, reject) => {
    const child = spawn('bash', ['-lc', command], {
      cwd: config.rootWorkspace,
      env,
      stdio: 'inherit',
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`Review agent terminated by signal: ${signal}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`Review agent failed with exit code: ${code}`));
        return;
      }
      resolve();
    });
    child.on('error', reject);
  });
  return { background: false };
}

async function discardRootReviewAliases(rootWorkspace, iid, aliasFile) {
  const targets = new Set();
  const named = String(aliasFile || '').trim() || `notion-review-${iid}.md`;
  targets.add(path.isAbsolute(named) ? named : path.join(rootWorkspace, named));
  targets.add(path.join(rootWorkspace, DEFAULT_REVIEW_ALIAS_FILE));

  const removed = [];
  for (const target of targets) {
    try {
      await fs.unlink(target);
      removed.push(path.relative(rootWorkspace, target).split(path.sep).join('/') || path.basename(target));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        print(`Could not remove ${target}: ${error.message || error}`, colors.yellow);
      }
    }
  }
  return removed;
}

async function main(argv = process.argv) {
  const args = parseArgs(argv);
  const postComment = Boolean(args['post-comment'] || args._[0] === 'comment');
  const dispatchRequested = Boolean(args.dispatch || args._[0] === 'run');
  if (args.help || args.h) {
    printUsage(postComment ? 'comment' : dispatchRequested ? 'run' : 'review');
    return 0;
  }

  const workspace = resolveWorkspaceFromArgv(
    argv,
    process.env.NOTION_TOOLKIT_WORKSPACE || process.env.NOTION_WORKSPACE || '',
  );
  const config = await resolveGitlabConfig(args, workspace);
  const mrRef = parseMrRef(getOptionalArg(args, 'mr-iid'), getOptionalArg(args, 'mr-url'));
  if (!mrRef?.iid) fail('Provide --mr-iid <id> or --mr-url <merge request url>.');

  const projectRef = await resolveProjectRef(config, config.remoteUrl, mrRef.projectPath);
  if (config.envSource) print(`env source: ${config.envSource}`, colors.dim);

  if (postComment) {
    const result = await postReviewComment(config, projectRef, mrRef.iid, {
      body: getOptionalArg(args, 'body'),
      filePath: getOptionalArg(args, 'path'),
      line: getOptionalArg(args, 'line'),
      discussionId: getOptionalArg(args, 'discussion-id'),
      resolve: parseBoolean(getOptionalArg(args, 'resolve', 'false'), false),
      dryRun: config.dryRun,
    });
    if (result.dryRun) return 0;
    if (result.reply) {
      const done = [result.posted ? 'reply posted' : '', result.resolved ? 'thread resolved' : ''].filter(Boolean);
      print(`!${mrRef.iid}: ${done.join(', ')}`, colors.green);
      return 0;
    }
    print(`Comment posted on !${mrRef.iid}${result.inline ? ' (inline)' : ''}`, colors.green);
    if (result.url) print(result.url, colors.dim);
    return 0;
  }

  if (dispatchRequested) config.dispatch = true;
  if (config.dispatch) {
    config.autoPublish = config.autoPublishRaw
      ? parseBoolean(config.autoPublishRaw, true)
      : true;
  } else {
    config.autoPublish = false;
  }

  const files = await writeReviewHandoff(config, projectRef, mrRef.iid);
  print(`MR !${files.iid}: ${files.title}`, colors.green);
  if (files.url) print(files.url, colors.dim);
  if (files.dryRun) return 0;

  print(`Review handoff: ${files.aliasFile}`, colors.green);
  print(`Stable alias: ${DEFAULT_REVIEW_ALIAS_FILE}`, colors.dim);

  if (config.dispatch) {
    if (!config.autoPublish) {
      print('Dispatching without auto-publish. The agent should not post GitLab comments.', colors.yellow);
    }
    const dispatchResult = await dispatchReviewAgent(config, files);
    if (!dispatchResult?.background) {
      const removed = await discardRootReviewAliases(
        config.rootWorkspace,
        files.iid,
        files.aliasFile,
      );
      if (removed.length > 0) {
        print(`Consumed review aliases removed: ${removed.join(', ')}`, colors.dim);
      }
    }
    return 0;
  }

  print('Do not post GitLab comments until the user asks. Then use notion-auto review-comment.', colors.yellow);
  print('Or run `notion-auto review-run` to dispatch cursor-agent automatically.', colors.dim);
  return 0;
}

main().catch((error) => {
  print(`Error: ${error?.message || String(error)}`, colors.red);
  process.exit(1);
});
