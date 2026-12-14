/**
 * A Notion ticket read through the Notion MCP, turned into the shapes `notion-agent-intake.js`
 * already uses for the REST API (page with typed properties, data source schema, comments, body
 * lines, attachments). Used when there is no NOTION_API_TOKEN.
 *
 * One Claude Code run (`runClaudeMcp`, small model) calls notion-fetch for the page and its data
 * source, notion-get-comments, and notion-get-file-content for each file the page cites. The code
 * here parses the raw tool results, so the ticket text and images reach the handoff unchanged.
 */

import { DEFAULT_NOTION_MCP_TOOL_PREFIX, runClaudeMcp } from './notion-mcp.js';

const HEX32 = /[0-9a-f]{32}/i;

export function dashedPageId(value) {
  const raw = String(value || '').trim();
  const dashed = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  let hex = dashed ? dashed[0].replace(/-/g, '') : '';
  if (!hex) {
    // A Notion URL ends its path with the id, after the title slug.
    const pathPart = raw.split(/[?#]/)[0];
    const matches = pathPart.match(/[0-9a-f]{32}/gi);
    hex = matches ? matches[matches.length - 1] : '';
  }
  if (!HEX32.test(hex)) return raw;
  hex = hex.toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function between(text, open, close) {
  const source = String(text || '');
  const start = source.indexOf(open);
  if (start < 0) return '';
  const end = source.indexOf(close, start + open.length);
  if (end < 0) return '';
  return source.slice(start + open.length, end);
}

function parseJsonSafe(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function fileNameFromReference(ref) {
  const match = decodeEntities(ref).match(/[?&]name=([^&]+)/);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1].replace(/\+/g, ' '));
  } catch {
    return match[1];
  }
}

export function fileReferences(markdown) {
  const refs = String(markdown || '').match(/notion-file-block:\/\/[^\s"'<>)\]]+/g) || [];
  return [...new Set(refs.map((ref) => decodeEntities(ref)))];
}

// Notion-flavoured Markdown (inline tags, mentions, media) as readable plain lines.
export function notionInlineToText(text) {
  return decodeEntities(
    String(text || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<mention-[a-z-]+\b[^>]*>([\s\S]*?)<\/mention-[a-z-]+>/gi, '$1')
      .replace(/<mention\b[^>]*url="(user:\/\/[^"]*)"[^>]*>([\s\S]*?)<\/mention>/gi, '@$2')
      .replace(/<mention\b[^>]*url="([^"]*)"[^>]*>([\s\S]*?)<\/mention>/gi, '$2 ($1)')
      .replace(
        /<(image|file|pdf|video|audio)\b[^>]*(?:source|src)="([^"]*)"[^>]*\/>/gi,
        (_, kind, ref) => `${kind === 'image' ? 'Image' : 'Attachment'}: ${fileNameFromReference(ref) || ref}`,
      )
      .replace(
        /<(image|file|pdf|video|audio)\b[^>]*(?:source|src)="([^"]*)"[^>]*>([\s\S]*?)<\/\1>/gi,
        (_, kind, ref, caption) => `${kind === 'image' ? 'Image' : 'Attachment'}: ${fileNameFromReference(ref) || ref}${caption.trim() ? ` (${caption.trim()})` : ''}`,
      )
      .replace(/<page\b[^>]*url="([^"]*)"[^>]*>([\s\S]*?)<\/page>/gi, 'Child page: $2 ($1)')
      .replace(/<database\b[^>]*url="([^"]*)"[^>]*>([\s\S]*?)<\/database>/gi, 'Database: $2 ($1)')
      .replace(/<code>([\s\S]*?)<\/code>/gi, '`$1`')
      .replace(/<\/td>\s*<td\b[^>]*>/gi, ' | ')
      .replace(/<\/?(?:b|i|u|s|em|strong|span|del|ins|sub|sup|mark|empty-block|table|thead|tbody|tr|td|th|colgroup|col|callout|details|summary|columns|column|toggle|content|synced_block|meeting-notes|unknown)\b[^>]*\/?>/gi, ''),
  );
}

export function markdownToBodyLines(markdown) {
  const lines = [];
  let inFence = false;
  for (const rawLine of String(markdown || '').replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*```/.test(rawLine)) {
      inFence = !inFence;
      lines.push(rawLine.trimEnd());
      continue;
    }
    const converted = inFence ? [rawLine] : notionInlineToText(rawLine).split('\n');
    for (const line of converted) {
      const trimmed = line.replace(/\t/g, '  ').trimEnd();
      if (trimmed.trim()) lines.push(trimmed);
    }
  }
  return lines;
}

function list(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    const parsed = parseJsonSafe(value, null);
    if (Array.isArray(parsed)) return parsed;
  }
  return value === null || value === undefined || value === '' ? [] : [value];
}

function richText(value) {
  const content = value === null || value === undefined ? '' : String(value);
  return content ? [{ type: 'text', text: { content }, plain_text: content }] : [];
}

function userIdFromUrl(value) {
  const match = String(value || '').match(/user:\/\/([^/\s]+)/);
  return match ? match[1] : String(value || '');
}

const SCHEMA_TO_REST_TYPE = {
  text: 'rich_text',
  person: 'people',
  auto_increment_id: 'unique_id',
};

function inferType(name, value) {
  if (Array.isArray(value)) {
    if (value.every((item) => String(item).startsWith('user://'))) return 'person';
    if (value.every((item) => /^https?:\/\//.test(String(item)))) return 'relation';
    return 'multi_select';
  }
  if (value === '__YES__' || value === '__NO__') return 'checkbox';
  if (typeof value === 'number') return 'number';
  if (String(value).startsWith('formulaResult://')) return 'formula';
  return /status/i.test(name) ? 'status' : 'text';
}

function restProperty(schemaType, name, props) {
  const value = props[name];
  const type = SCHEMA_TO_REST_TYPE[schemaType] || schemaType;
  switch (schemaType) {
    case 'title':
      return { id: name, type, title: richText(value) };
    case 'text':
      return { id: name, type, rich_text: richText(value) };
    case 'status':
      return { id: name, type, status: value ? { name: String(value) } : null };
    case 'select':
      return { id: name, type, select: value ? { name: String(value) } : null };
    case 'multi_select':
      return { id: name, type, multi_select: list(value).map((item) => ({ name: String(item) })) };
    case 'person':
      return { id: name, type, people: list(value).map((item) => ({ object: 'user', id: userIdFromUrl(item) })) };
    case 'relation':
      return { id: name, type, relation: list(value).map((item) => ({ id: dashedPageId(item) })) };
    case 'checkbox':
      return { id: name, type, checkbox: value === '__YES__' || value === true };
    case 'number':
      return { id: name, type, number: value === null || value === undefined || value === '' ? null : Number(value) };
    case 'url':
    case 'email':
    case 'phone_number':
      return { id: name, type, [type]: value ? String(value) : null };
    case 'date': {
      const start = props[`date:${name}:start`];
      return { id: name, type, date: start ? { start, end: props[`date:${name}:end`] || null } : null };
    }
    case 'auto_increment_id':
      return { id: name, type, unique_id: { number: value === '' || value == null ? null : Number(value), prefix: null } };
    case 'created_time':
    case 'last_edited_time':
      return { id: name, type, [type]: value || null };
    default:
      return null;
  }
}

// The data source's schema from a notion-fetch of its collection:// URL, as { name: {type, options} }.
export function parseDataSourceFetch(text) {
  const outer = parseJsonSafe(text, null);
  const body = outer?.text || String(text || '');
  const state = parseJsonSafe(between(body, '<data-source-state>', '</data-source-state>').trim(), null);
  const schema = state?.schema && typeof state.schema === 'object' ? state.schema : {};
  const urlMatch = body.match(/<data-source url="collection:\/\/([0-9a-f-]+)"/i);
  return { id: urlMatch ? urlMatch[1] : '', name: String(state?.name || ''), schema };
}

// REST-shaped data source (`GET /data_sources/:id`), enough for intake's sprint option lookup.
export function restDataSource(dataSource) {
  const properties = {};
  for (const [name, entry] of Object.entries(dataSource?.schema || {})) {
    const schemaType = String(entry?.type || '');
    const type = SCHEMA_TO_REST_TYPE[schemaType] || schemaType;
    const property = { id: name, name, type };
    if (schemaType === 'select' || schemaType === 'multi_select') {
      property[type] = { options: (entry.options || []).map((option) => ({ name: option.name, color: option.color })) };
    } else if (schemaType === 'status') {
      const options = Object.values(entry.groups || {}).flat();
      property.status = { options: options.map((option) => ({ name: option.name, color: option.color })) };
    } else {
      property[type] = {};
    }
    properties[name] = property;
  }
  return { object: 'data_source', id: dataSource?.id || '', title: richText(dataSource?.name || ''), properties };
}

// A notion-fetch result for a page as a REST page object, typed by the data source schema when
// known (otherwise by the shape of each value).
export function parsePageFetch(text, schema = {}) {
  const outer = parseJsonSafe(text, null);
  if (!outer?.text) throw new Error(`Unexpected notion-fetch result: ${String(text || '').slice(0, 200)}`);
  const body = outer.text;
  const props = parseJsonSafe(between(body, '<properties>', '</properties>').trim(), {}) || {};
  const contentStart = body.indexOf('<content>');
  const contentEnd = body.lastIndexOf('</content>');
  const markdown = contentStart >= 0 && contentEnd > contentStart ? body.slice(contentStart + 9, contentEnd).trim() : '';
  const pageUrl = String(outer.url || props.url || '').split('?')[0];
  const dataSourceId = (body.match(/<parent-data-source url="collection:\/\/([0-9a-f-]+)"/i) || [])[1] || '';
  const databaseUrl = (body.match(/<ancestor-\d+-database url="([^"]+)"/i) || [])[1] || '';
  const properties = {};
  const names = new Set([
    ...Object.keys(schema),
    ...Object.keys(props).filter((key) => !key.startsWith('date:') && key !== 'url'),
  ]);
  for (const name of names) {
    const schemaType = schema[name]?.type || inferType(name, props[name]);
    if (!(name in props) && schemaType !== 'date' && !schema[name]) continue;
    const property = restProperty(schemaType, name, props);
    if (property) properties[name] = property;
  }
  // The title property is not always in the schema we got; the fetch gives the title itself.
  if (!Object.values(properties).some((property) => property.type === 'title') && outer.title) {
    const titleName = Object.keys(props).find((key) => props[key] === outer.title) || 'title';
    properties[titleName] = restProperty('title', titleName, { [titleName]: outer.title });
  }
  return {
    page: {
      object: 'page',
      id: dashedPageId(pageUrl),
      url: pageUrl,
      last_edited_time: String(outer.page_last_edited_at || props['Last edited time'] || ''),
      parent: {
        type: dataSourceId ? 'data_source_id' : 'workspace',
        ...(dataSourceId ? { data_source_id: dataSourceId } : {}),
        ...(databaseUrl ? { database_id: dashedPageId(databaseUrl) } : {}),
      },
      properties,
    },
    markdown,
    title: String(outer.title || ''),
    dataSourceId,
  };
}

// notion-get-comments XML as intake's normalized comments, oldest first.
export function parseCommentsXml(text) {
  const body = String(text || '');
  const xml = parseJsonSafe(body, null)?.text || body;
  const comments = [];
  const discussionPattern = /<discussion\b([^>]*)>([\s\S]*?)<\/discussion>/g;
  for (const discussion of xml.matchAll(discussionPattern)) {
    const discussionId = ((discussion[1].match(/\bid="([^"]*)"/) || [])[1] || '').split('/').pop();
    for (const comment of discussion[2].matchAll(/<comment\b([^>]*)>([\s\S]*?)<\/comment>/g)) {
      const attrs = comment[1];
      const userUrl = (attrs.match(/\buser-url="([^"]*)"/) || [])[1] || '';
      const userParts = userUrl.replace(/^user:\/\//, '').split('/');
      comments.push({
        id: (attrs.match(/\bid="([^"]*)"/) || [])[1] || '',
        createdAt: (attrs.match(/\bdatetime="([^"]*)"/) || [])[1] || '',
        discussionId,
        createdBy: decodeEntities(userParts[1] || userParts[0] || 'unknown'),
        text: notionInlineToText(comment[2]).trim(),
        attachedImages: Number((attrs.match(/\bimage-attached-count="(\d+)"/) || [])[1] || 0),
      });
    }
  }
  comments.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return comments;
}

function toolNames(prefix) {
  return {
    fetch: `${prefix}fetch`,
    comments: `${prefix}get-comments`,
    fileContent: `${prefix}get-file-content`,
    updatePage: `${prefix}update-page`,
  };
}

/**
 * Reads one ticket: page, data source schema, comments, and up to `maxFiles` files the page cites.
 * Resolves to { page, dataSource, markdown, bodyLines, comments, files, costUsd }.
 */
export async function fetchTicketViaMcp({
  cwd,
  pageRef,
  model,
  claudeBin = '',
  toolPrefix = DEFAULT_NOTION_MCP_TOOL_PREFIX,
  maxFiles = 10,
  logPath = '',
}) {
  const tools = toolNames(toolPrefix);
  const prompt = [
    'You fetch one Notion ticket for a script. The script reads the raw results of your tool calls, so never summarise or repeat them.',
    `1. Call ${tools.fetch} with id "${pageRef}".`,
    `2. If that page names a parent data source (<parent-data-source url="collection://...">), call ${tools.fetch} with id set to that collection:// URL.`,
    `3. Call ${tools.comments} with page_id "${pageRef}" and include_resolved true. If its result lists omitted discussions, call it again with each omitted discussion_id.`,
    `4. For each notion-file-block:// reference in the page content (up to ${maxFiles}), call ${tools.fileContent} once with its "file" argument set to that reference, copied exactly. Skip this step if there are none.`,
    'Then answer with the single word DONE.',
  ].join('\n');
  const run = await runClaudeMcp({
    cwd,
    prompt,
    tools: [tools.fetch, tools.comments, tools.fileContent],
    model,
    claudeBin,
    logPath,
    maxTurns: 10 + maxFiles,
  });
  const fetches = run.calls.filter((call) => call.name === tools.fetch && !call.isError);
  const pageCall = fetches.find((call) => !String(call.input?.id || '').startsWith('collection://'));
  if (!pageCall) {
    throw new Error(`Could not read the ticket through the Notion MCP (${run.reason || run.result || 'no page fetched'}).`);
  }
  const dsCall = fetches.find((call) => String(call.input?.id || '').startsWith('collection://'));
  const dataSource = dsCall ? parseDataSourceFetch(dsCall.text) : { id: '', name: '', schema: {} };
  const parsed = parsePageFetch(pageCall.text, dataSource.schema);
  if (!dataSource.id) dataSource.id = parsed.dataSourceId;

  const comments = [];
  const seenComments = new Set();
  for (const call of run.calls.filter((entry) => entry.name === tools.comments && !entry.isError)) {
    for (const comment of parseCommentsXml(call.text)) {
      if (seenComments.has(comment.id)) continue;
      seenComments.add(comment.id);
      comments.push(comment);
    }
  }
  comments.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

  const files = [];
  for (const ref of fileReferences(parsed.markdown).slice(0, maxFiles)) {
    const call = run.calls.find((entry) => entry.name === tools.fileContent && decodeEntities(entry.input?.file) === ref);
    const image = call?.images?.[0];
    let data = image?.data || '';
    let mediaType = image?.mediaType || '';
    // Non-image files come back as text or base64 text; only images are kept byte-exact.
    if (!data && call && !call.isError && /^[A-Za-z0-9+/=\s]+$/.test(call.text.trim()) && call.text.trim().length > 64) {
      data = call.text.trim();
    }
    files.push({
      ref,
      name: fileNameFromReference(ref) || 'attachment',
      kind: /\.(png|jpe?g|gif|webp|svg)$/i.test(fileNameFromReference(ref)) || mediaType.startsWith('image/') ? 'image' : 'file',
      mediaType,
      data,
      error: call ? (call.isError ? call.text.slice(0, 200) : data ? '' : 'no file data returned') : 'not fetched',
    });
  }

  return {
    page: parsed.page,
    dataSource,
    markdown: parsed.markdown,
    bodyLines: markdownToBodyLines(parsed.markdown),
    comments,
    files,
    costUsd: run.costUsd,
  };
}

// A single page (e.g. a sub-item), typed with an already known schema.
export async function fetchPageViaMcp({ cwd, pageRef, schema = {}, model, claudeBin = '', toolPrefix = DEFAULT_NOTION_MCP_TOOL_PREFIX, logPath = '' }) {
  const tools = toolNames(toolPrefix);
  const run = await runClaudeMcp({
    cwd,
    prompt: `Call ${tools.fetch} with id "${pageRef}", then answer with the single word DONE. Never summarise the result.`,
    tools: [tools.fetch],
    model,
    claudeBin,
    logPath,
    maxTurns: 4,
  });
  const call = run.calls.find((entry) => entry.name === tools.fetch && !entry.isError);
  if (!call) throw new Error(`Could not read page ${pageRef} through the Notion MCP (${run.reason || run.result}).`);
  return parsePageFetch(call.text, schema).page;
}

// REST property payloads (as intake builds them for PATCH /pages/:id) as notion-update-page values.
export function restPropertiesToMcp(properties) {
  const out = {};
  for (const [name, value] of Object.entries(properties || {})) {
    if (!value || typeof value !== 'object') continue;
    if ('multi_select' in value) out[name] = JSON.stringify((value.multi_select || []).map((item) => item.name));
    else if ('select' in value) out[name] = value.select ? value.select.name : null;
    else if ('status' in value) out[name] = value.status ? value.status.name : null;
    else if ('checkbox' in value) out[name] = value.checkbox ? '__YES__' : '__NO__';
    else if ('number' in value) out[name] = value.number;
    else if ('url' in value) out[name] = value.url;
    else if ('rich_text' in value) out[name] = (value.rich_text || []).map((part) => part.text?.content || part.plain_text || '').join('');
    else if ('relation' in value) out[name] = (value.relation || []).map((item) => item.id);
    else if ('people' in value) out[name] = (value.people || []).map((item) => item.id);
  }
  return out;
}

export async function updatePagePropertiesViaMcp({ cwd, pageId, properties, model, claudeBin = '', toolPrefix = DEFAULT_NOTION_MCP_TOOL_PREFIX, logPath = '' }) {
  const tools = toolNames(toolPrefix);
  const args = { page_id: pageId, command: 'update_properties', properties, allow_async: false };
  const run = await runClaudeMcp({
    cwd,
    prompt:
      `Call ${tools.updatePage} exactly once with these arguments, unchanged: ${JSON.stringify(args)}. ` +
      'Do not change anything else. Then answer with the single word UPDATED, or FAILED: followed by the error.',
    tools: [tools.updatePage],
    model,
    claudeBin,
    logPath,
    maxTurns: 4,
  });
  const call = run.calls.find((entry) => entry.name === tools.updatePage);
  if (!call || call.isError) {
    throw new Error(`Could not update page ${pageId} through the Notion MCP (${call?.text?.slice(0, 200) || run.reason || run.result}).`);
  }
}
