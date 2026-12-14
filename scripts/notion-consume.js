#!/usr/bin/env node
/**
 * notion consume
 *
 * Takes a read handoff out of the repo root by moving it to the system trash, like the VS Code
 * Discard button does for an untracked file. Without a usable trash (no `gio`, or the filesystem
 * has none) it moves the file to .notion/consumed/ (git-ignored) instead. Agents run this rather
 * than `rm`, so the file stays recoverable. It never deletes or overwrites.
 */

import process from 'process';
import fs from 'fs/promises';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

export const CONSUMED_DIR = '.notion/consumed';
const ALIAS_RE = /^notion-(?:handoff|review)(?:-[A-Za-z0-9._-]+)?\.md$/;

export function isRootAliasName(name) {
  return ALIAS_RE.test(String(name || ''));
}

async function lstatOrNull(target) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

// A bare name means the main checkout, also when the command runs inside a ticket worktree.
function mainCheckout(cwd) {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
  });
  const gitDir = result.status === 0 ? String(result.stdout || '').trim() : '';
  return path.basename(gitDir) === '.git' ? path.dirname(gitDir) : cwd;
}

function moveToTrash(source) {
  const result = spawnSync('gio', ['trash', '--', source], { encoding: 'utf8', timeout: 15_000 });
  return result.status === 0;
}

async function discard(source, trash) {
  if (trash(source) && !(await lstatOrNull(source))) return 'system trash';
  return moveToConsumed(source);
}

async function moveToConsumed(source) {
  const dir = path.join(path.dirname(source), CONSUMED_DIR);
  await fs.mkdir(dir, { recursive: true });
  const { name, ext } = path.parse(source);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (let attempt = 0; ; attempt += 1) {
    const target = path.join(dir, `${name}.${stamp}${attempt ? `-${attempt}` : ''}${ext}`);
    if (await lstatOrNull(target)) continue;
    await fs.rename(source, target);
    return target;
  }
}

export async function consumeAlias(
  fileArg,
  { workspace = '', cwd = process.cwd(), trash = moveToTrash } = {},
) {
  const raw = String(fileArg || '').trim().replace(/^@/, '');
  const name = path.basename(raw);
  if (!isRootAliasName(name)) {
    throw new Error(`Not a root handoff file: ${raw || '(none)'}. Expected notion-handoff*.md or notion-review*.md.`);
  }
  const base = workspace ? path.resolve(cwd, workspace) : raw === name ? mainCheckout(cwd) : cwd;
  const source = path.resolve(base, raw);
  const root = path.dirname(source);
  const notionDir = await lstatOrNull(path.join(root, '.notion'));
  if (!notionDir?.isDirectory()) throw new Error(`Not a notion-auto workspace root: ${root}`);

  const stat = await lstatOrNull(source);
  if (!stat) return { moved: [], missing: source };
  if (!stat.isFile()) throw new Error(`Not a regular file: ${source}`);

  const moved = [{ from: source, to: await discard(source, trash) }];

  // notion-review.md is a copy of the latest review handoff; take it along when it is this MR's.
  if (/^notion-review-\d+\.md$/.test(name)) {
    const stable = path.join(root, 'notion-review.md');
    const stableStat = await lstatOrNull(stable);
    if (stableStat?.isFile() && (await fs.readFile(stable, 'utf8')).includes(`- **This file:** \`${name}\``)) {
      moved.push({ from: stable, to: await discard(stable, trash) });
    }
  }
  return { moved, missing: '' };
}

async function main(argv = process.argv) {
  const files = [];
  let workspace = '';
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--workspace') workspace = argv[(i += 1)] || '';
    else if (token.startsWith('--workspace=')) workspace = token.slice('--workspace='.length);
    else if (token === '--help' || token === '-h') {
      files.length = 0;
      break;
    } else if (token.startsWith('--')) throw new Error(`Unknown option: ${token}`);
    else files.push(token);
  }
  if (files.length === 0) {
    console.log('Usage: notion-auto consume <notion-handoff-slug.md | notion-review-iid.md> [--workspace <path>]');
    console.log(`Moves the handoff to the system trash (or ${CONSUMED_DIR}/ when there is none).`);
    return;
  }
  for (const file of files) {
    const result = await consumeAlias(file, { workspace });
    if (result.missing) console.log(`Already consumed: ${result.missing}`);
    for (const entry of result.moved) console.log(`Consumed: ${entry.from} -> ${entry.to}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Error: ${error?.message || String(error)}`);
    process.exit(1);
  });
}
