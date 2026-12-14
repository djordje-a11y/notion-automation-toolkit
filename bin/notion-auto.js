#!/usr/bin/env node

import process from 'process';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const TOOLKIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCRIPT_MAP = {
  start: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-automation-start.js'),
    prependArgs: [],
  },
  check: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-automation-start.js'),
    prependArgs: ['--check'],
  },
  stop: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-automation-stop.js'),
    prependArgs: [],
  },
  init: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-automation-init.js'),
    prependArgs: [],
  },
  bridge: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-polling-bridge.js'),
    prependArgs: [],
  },
  intake: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-agent-intake.js'),
    prependArgs: [],
  },
  'reply-latest': {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-reply-latest.js'),
    prependArgs: [],
  },
  tickets: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-list-tickets.js'),
    prependArgs: [],
  },
  done: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-done.js'),
    prependArgs: [],
  },
  port: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-port.js'),
    prependArgs: [],
  },
  push: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-push.js'),
    prependArgs: [],
  },
  review: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-mr-review.js'),
    prependArgs: [],
  },
  'review-comment': {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-mr-review.js'),
    prependArgs: ['--post-comment'],
  },
  'review-run': {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-mr-review.js'),
    prependArgs: ['--dispatch'],
  },
  'mr-watch': {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-mr-watch.js'),
    prependArgs: [],
  },
  cleanup: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-polling-bridge.js'),
    prependArgs: [],
    pageIdFlag: '--cleanup-page-id',
  },
  handoff: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-handoff.js'),
    prependArgs: [],
  },
  consume: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-consume.js'),
    prependArgs: [],
  },
  launch: {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-launch-agent.js'),
    prependArgs: [],
  },
  'slack-review': {
    script: path.resolve(TOOLKIT_ROOT, 'scripts/notion-slack-review.js'),
    prependArgs: [],
  },
};

function printUsage() {
  // eslint-disable-next-line no-console
  console.log(
    [
      '',
      'notion-auto / na (standalone notion automation toolkit)',
      '',
      'Usage:',
      '  notion-auto <command> [--workspace <path>] [command-options...]',
      '  na <command> [--workspace <path>] [command-options...]',
      '  (If --workspace is omitted, current directory is used)',
      '',
      'Commands:',
      '  init    Add local ignore entries + create .notion dirs in a workspace',
      '  check   Validate notion automation setup for a workspace',
      '  start   Start Notion polling bridge workflow',
      '  stop    Stop polling bridge process for a workspace',
      '  bridge  Run polling bridge directly',
      '  handoff  Paste ticket links (or pass them) and get a handoff, branch and worktree for each',
      '  intake  Run intake directly',
      '  reply-latest  Add comment to the latest discussion (fallback: page comment)',
      '  tickets  List active tracked ticket worktrees',
      '  done    Push, open one MR to GITLAB_TARGET_BRANCH with reviewers, set the ticket status, and watch the MR',
      '  port    Legacy: port a main-based branch onto <branch>-<target> and open those MRs',
      '  push    Commit changes, push, open MR to GITLAB_TARGET_BRANCH, assign reviewers, and watch the MR',
      '  launch  Start or continue the background Claude agent for a ticket (--list shows them)',
      '  mr-watch  Fix review threads, merge when approved, and report the deploy on the ticket',
      '  review  Write a GitLab MR review handoff (@notion-review-<iid>.md)',
      '  review-run  Write the handoff and dispatch cursor-agent for the MR',
      '  review-comment  Post a GitLab MR comment after the review discussion',
      '  consume  Move a read handoff from the repo root to the system trash',
      '  cleanup  Remove a finished ticket\'s intake files, handoff alias, and worktree (if clean and pushed)',
      '  slack-review  Review MRs you are mentioned on in Slack; approve once every thread is resolved',
      '',
      'Examples:',
      '  na init --workspace /path/to/repo',
      '  na check --workspace /path/to/repo',
      '  na start --workspace /path/to/repo',
      '  na stop --workspace /path/to/repo',
      '  na handoff        (then paste ticket links, empty line to finish)',
      '  na intake --workspace /path/to/repo --page-id <notion-page-id> --dispatch',
      '  na tickets --checkout',
      '  na done',
      '  na port',
      '  na push --message "Fix ticket behavior"',
      '  na review --mr-iid 42',
      '  na review-run --mr-iid 42',
      '  na review-comment --mr-iid 42 --body "Consider X instead of Y"',
      '  na consume notion-handoff-<slug>.md',
      '  na launch --list',
      '  na mr-watch --list',
      '  na cleanup --page-id <notion-page-id>',
      '  na slack-review --check',
      '',
    ].join('\n'),
  );
}

function parseCommand(argv = process.argv) {
  const args = argv.slice(2);
  let command = '';
  let commandIndex = -1;
  for (let i = 0; i < args.length; i += 1) {
    const token = String(args[i] || '').trim();
    if (!token || token.startsWith('--')) continue;
    command = token;
    commandIndex = i;
    break;
  }
  return { command, commandIndex, args };
}

async function main(argv = process.argv) {
  const { command, commandIndex, args } = parseCommand(argv);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printUsage();
    return 0;
  }

  const target = SCRIPT_MAP[command];
  if (!target) {
    // eslint-disable-next-line no-console
    console.error(`Unknown command: ${command}`);
    printUsage();
    return 1;
  }

  const commandArgs = [...args];
  commandArgs.splice(commandIndex, 1);
  if (target.pageIdFlag) {
    // `notion-auto cleanup --page-id <id>` runs the bridge's one-shot `--cleanup-page-id <id>`.
    for (let i = 0; i < commandArgs.length; i += 1) {
      if (commandArgs[i] === '--page-id') commandArgs[i] = target.pageIdFlag;
      else if (commandArgs[i].startsWith('--page-id=')) commandArgs[i] = `${target.pageIdFlag}=${commandArgs[i].slice(10)}`;
    }
  }

  return new Promise((resolve, reject) => {
    const child = spawn('node', [target.script, ...target.prependArgs, ...commandArgs], {
      cwd: process.cwd(),
      env: process.env,
      stdio: 'inherit',
    });

    child.on('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`notion-auto ${command} terminated by signal ${signal}`));
        return;
      }
      resolve(code || 0);
    });
    child.on('error', (error) => reject(error));
  });
}

main()
  .then((exitCode) => process.exit(exitCode))
  .catch((error) => {
    // eslint-disable-next-line no-console
    console.error(error?.message || String(error));
    process.exit(1);
  });
