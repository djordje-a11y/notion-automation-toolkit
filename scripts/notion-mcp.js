/**
 * Notion through Claude Code and the Notion MCP, for workspaces without an integration token.
 *
 * `runClaudeMcp` starts one `claude -p` run limited to the given MCP tools and reads the run's
 * event stream (`--output-format stream-json`). The raw results of the tool calls come from that
 * stream, so the model only decides which calls to make and never retypes what Notion returned.
 * A small model (NOTION_MCP_MODEL, default haiku) is enough for that.
 */

import process from 'process';
import path from 'path';
import fs from 'fs/promises';
import { constants as fsConstants } from 'fs';
import { spawn } from 'child_process';

export const DEFAULT_NOTION_MCP_MODEL = 'haiku';
export const DEFAULT_NOTION_MCP_TOOL_PREFIX = 'mcp__notion__notion-';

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

export async function resolveClaudeBinary(configured) {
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

function toolResultParts(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  const parts = Array.isArray(content) ? content : [];
  return {
    text: parts
      .filter((part) => part?.type === 'text')
      .map((part) => String(part.text || ''))
      .join('\n'),
    images: parts
      .filter((part) => part?.type === 'image' && part.source?.data)
      .map((part) => ({ mediaType: String(part.source.media_type || ''), data: String(part.source.data) })),
  };
}

// Reads a `claude -p --output-format stream-json --verbose` transcript: the calls of the given
// tools with their raw results, plus the final answer and cost.
export function parseClaudeStream(streamText, tools = []) {
  const wanted = new Set(tools);
  const byId = new Map();
  const calls = [];
  let result = '';
  let isError = false;
  let costUsd = 0;
  let sawResult = false;
  for (const line of String(streamText || '').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'assistant') {
      for (const block of event.message?.content || []) {
        if (block?.type !== 'tool_use' || (wanted.size > 0 && !wanted.has(block.name))) continue;
        const call = { id: block.id, name: block.name, input: block.input || {}, text: '', images: [], isError: false, done: false };
        byId.set(block.id, call);
        calls.push(call);
      }
    } else if (event.type === 'user') {
      for (const block of event.message?.content || []) {
        if (block?.type !== 'tool_result') continue;
        const call = byId.get(block.tool_use_id);
        if (!call) continue;
        const parts = toolResultParts(block.content);
        call.text = parts.text;
        call.images = parts.images;
        call.isError = Boolean(block.is_error);
        call.done = true;
      }
    } else if (event.type === 'result') {
      sawResult = true;
      result = String(event.result || '');
      isError = Boolean(event.is_error);
      costUsd = Number(event.total_cost_usd || 0);
    }
  }
  return { calls: calls.filter((call) => call.done), result, isError: isError || !sawResult, costUsd };
}

/**
 * One `claude -p` run with only `tools` allowed. Resolves to
 * { ok, calls, result, costUsd, reason }; `calls` hold each tool call's input and raw result.
 */
export async function runClaudeMcp({
  cwd,
  prompt,
  tools,
  model = DEFAULT_NOTION_MCP_MODEL,
  claudeBin = '',
  timeoutMs = 5 * 60_000,
  maxTurns = 12,
  logPath = '',
}) {
  const bin = await resolveClaudeBinary(claudeBin);
  if (!bin) {
    return { ok: false, calls: [], result: '', costUsd: 0, reason: 'Claude Code binary not found (install it or set GITLAB_REVIEW_CLAUDE_BIN)' };
  }
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--max-turns', String(maxTurns), '--allowedTools', ...tools];
  if (model && model !== 'inherit') args.push('--model', model);
  // Spawned without a shell: the prompt is an argument, never parsed by bash.
  const output = await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(bin, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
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
  const parsed = parseClaudeStream(output.stdout, tools);
  if (logPath) {
    const summary = parsed.calls
      .map((call) => `  ${call.name} ${JSON.stringify(call.input).slice(0, 200)} -> ${call.isError ? 'ERROR ' : ''}${call.text.length} chars${call.images.length ? `, ${call.images.length} image(s)` : ''}`)
      .join('\n');
    await fs.mkdir(path.dirname(logPath), { recursive: true }).catch(() => {});
    await fs
      .appendFile(
        logPath,
        `\n--- ${new Date().toISOString()} exit ${output.code} cost $${parsed.costUsd.toFixed(4)} ---\n${summary}\nanswer: ${parsed.result}\n${output.stderr}\n`,
      )
      .catch(() => {});
  }
  const ok = output.code === 0 && !parsed.isError;
  const reason = ok
    ? ''
    : `${(parsed.result || output.stderr || `exit ${output.code}`).replace(/\s+/g, ' ').trim().slice(0, 300)}${logPath ? `; log: ${logPath}` : ''}`;
  return { ok, calls: parsed.calls, result: parsed.result, costUsd: parsed.costUsd, reason };
}
