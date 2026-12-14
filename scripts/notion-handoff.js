#!/usr/bin/env node
/**
 * notion handoff
 *
 * Makes handoffs for several tickets at once: paste Notion ticket links (any text containing them
 * works), and each one goes through `notion-auto intake --dispatch` in turn (branch from the latest
 * base branch, ticket worktree, `notion-handoff-<slug>.md`). Links can also be passed as arguments
 * or piped in.
 *
 * The repo is --workspace, else NOTION_TOOLKIT_WORKSPACE, else the nearest folder up from here
 * with a .notion.local, else the repo used last time (remembered in ~/.config/notion-auto).
 */

import process from 'process';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import fsSync from 'fs';
import readline from 'readline';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { dashedPageId } from './notion-mcp-ticket.js';

const INTAKE_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'notion-agent-intake.js');
const colors = { reset: '\x1b[0m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m', dim: '\x1b[2m' };

function print(message, color = '') {
  // eslint-disable-next-line no-console
  console.log(`${color}${message}${colors.reset}`);
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
}

// Notion links and bare page ids in any pasted text, one entry per page, in paste order.
export function extractTicketRefs(text) {
  const source = String(text || '');
  const found = [];
  const pattern =
    /https?:\/\/[^\s<>"'`)\]]*notion\.(?:so|site|com)\/[^\s<>"'`)\]]+|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{32}\b/gi;
  for (const match of source.matchAll(pattern)) {
    const ref = match[0];
    const id = dashedPageId(ref);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(id)) continue;
    if (found.some((entry) => entry.id === id)) continue;
    found.push({ ref, id });
  }
  return found;
}

// What intake printed that the summary needs: the handoff to attach, the worktree and branch.
export function summarizeIntakeOutput(output) {
  const text = stripAnsi(output);
  const pick = (pattern) => (text.match(pattern) || [])[1] || '';
  return {
    rootHandoff: pick(/Root handoff alias \(@ this file from root workspace\): (.+)/),
    handoff: pick(/Stable handoff alias \(@ this file in Cursor Agent\): (.+)/),
    worktree: pick(/Worktree mode: (?:created|reusing) worktree '([^']+)'/),
    branch: pick(/Prepared git branch: (\S+)/) || pick(/Worktree mode: (?:created|reusing) worktree '[^']+' for branch '([^']+)'/) || pick(/Branch candidate: (\S+)/),
    contextFile: pick(/Context file: (.+\.context\.json)/),
  };
}

function configDir() {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'notion-auto');
}

function findWorkspaceUp(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fsSync.existsSync(path.join(dir, '.notion.local'))) {
      // A ticket worktree lives inside the repo's .notion/; use the repo itself.
      const marker = `${path.sep}.notion${path.sep}`;
      const index = dir.indexOf(marker);
      return index >= 0 && fsSync.existsSync(path.join(dir.slice(0, index), '.notion.local')) ? dir.slice(0, index) : dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return '';
    dir = parent;
  }
}

async function resolveWorkspace(args) {
  const explicit = args.workspace || process.env.NOTION_TOOLKIT_WORKSPACE || process.env.NOTION_WORKSPACE || '';
  let workspace = explicit ? path.resolve(explicit) : findWorkspaceUp(process.cwd());
  const rememberFile = path.join(configDir(), 'workspace');
  if (!workspace) {
    workspace = String(await fs.readFile(rememberFile, 'utf8').catch(() => '')).trim();
    if (workspace && !fsSync.existsSync(path.join(workspace, '.notion.local'))) workspace = '';
  }
  if (!workspace) {
    print('Which repo? Run this once from the repo (or pass --workspace <repo>); it is remembered after that.', colors.red);
    process.exit(1);
  }
  await fs.mkdir(configDir(), { recursive: true }).catch(() => {});
  await fs.writeFile(rememberFile, `${workspace}\n`).catch(() => {});
  return workspace;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 2; i < argv.length; i += 1) {
    const token = String(argv[i]);
    if (token === '--workspace') args.workspace = argv[++i];
    else if (token.startsWith('--workspace=')) args.workspace = token.slice(12);
    else if (token === '--no-dispatch') args.noDispatch = true;
    else if (token === '--help' || token === '-h') args.help = true;
    else args._.push(token);
  }
  return args;
}

async function readAll(stream) {
  let text = '';
  for await (const chunk of stream) text += chunk;
  return text;
}

// Interactive: collect pasted lines until an empty line once at least one link was read.
async function askForLinks() {
  print('Paste ticket links (any number, any format), then press Enter on an empty line:', colors.cyan);
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  let text = '';
  for await (const line of rl) {
    if (!line.trim() && extractTicketRefs(text).length > 0) break;
    text += `${line}\n`;
  }
  rl.close();
  return text;
}

function runIntake(workspace, ref, dispatch) {
  return new Promise((resolve) => {
    const args = [INTAKE_SCRIPT, '--workspace', workspace, '--page-id', ref];
    if (dispatch) args.push('--dispatch');
    let output = '';
    const child = spawn('node', args, { cwd: workspace, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('exit', (code) => resolve({ code: code ?? 1, output }));
    child.on('error', (error) => resolve({ code: 1, output: `${output}\n${error?.message || error}` }));
  });
}

async function main(argv = process.argv) {
  const args = parseArgs(argv);
  if (args.help) {
    print('Usage: notion-auto handoff [ticket links...] [--workspace <repo>] [--no-dispatch]');
    print('Without links it asks you to paste them. Each ticket gets its branch, worktree and notion-handoff-<slug>.md.');
    return 0;
  }
  const workspace = await resolveWorkspace(args);
  let text = args._.join('\n');
  if (!text.trim()) text = process.stdin.isTTY ? await askForLinks() : await readAll(process.stdin);
  const tickets = extractTicketRefs(text);
  if (tickets.length === 0) {
    print('No Notion ticket links found.', colors.yellow);
    return 1;
  }

  const logPath = path.join(workspace, '.notion', 'intake', 'handoff-batch.log');
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  print(`${tickets.length} ticket(s) for ${workspace}${args.noDispatch ? ' (handoff only, no branch or worktree)' : ''}.`, colors.dim);
  const results = [];
  for (const [index, ticket] of tickets.entries()) {
    print(`[${index + 1}/${tickets.length}] ${ticket.ref}`, colors.cyan);
    const started = Date.now();
    const run = await runIntake(workspace, ticket.ref, !args.noDispatch);
    await fs.appendFile(logPath, `\n=== ${new Date().toISOString()} ${ticket.ref} (exit ${run.code}) ===\n${stripAnsi(run.output)}`);
    const summary = summarizeIntakeOutput(run.output);
    const context = summary.contextFile ? JSON.parse(await fs.readFile(summary.contextFile, 'utf8').catch(() => '{}')) : {};
    summary.title = String(context?.ticket?.title || '');
    const seconds = Math.round((Date.now() - started) / 1000);
    if (run.code === 0) {
      print(`  done in ${seconds}s: ${summary.title || ticket.id}`, colors.green);
    } else {
      const tail = stripAnsi(run.output).trim().split('\n').slice(-6).map((line) => `    ${line}`).join('\n');
      print(`  failed after ${seconds}s:\n${tail}`, colors.red);
    }
    results.push({ ticket, run, summary });
  }

  print('');
  print('Handoffs:', colors.cyan);
  for (const { ticket, run, summary } of results) {
    if (run.code !== 0) {
      print(`  FAILED  ${ticket.ref}  (details: ${path.relative(workspace, logPath)})`, colors.red);
      continue;
    }
    const handoff = summary.rootHandoff ? path.relative(workspace, summary.rootHandoff) : summary.handoff;
    print(`  @${handoff || '(handoff path not reported)'}`, colors.green);
    print(`     ${summary.title || ticket.id}${summary.branch ? `  [${summary.branch}]` : ''}`, colors.dim);
    if (summary.worktree) print(`     worktree: ${summary.worktree}`, colors.dim);
  }
  return results.every(({ run }) => run.code === 0) ? 0 : 1;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      print(`Error: ${error?.message || error}`, colors.red);
      process.exit(1);
    });
}
