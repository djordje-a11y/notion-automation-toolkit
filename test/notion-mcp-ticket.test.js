import test from 'node:test';
import assert from 'node:assert/strict';

import { parseClaudeStream } from '../scripts/notion-mcp.js';
import {
  dashedPageId,
  markdownToBodyLines,
  parseCommentsXml,
  parseDataSourceFetch,
  parsePageFetch,
  restDataSource,
  restPropertiesToMcp,
} from '../scripts/notion-mcp-ticket.js';

const PAGE_HEX = '42b9b3892704818bbcf7e6e1c2994516';
const PAGE_ID = '42b9b389-2704-818b-bcf7-e6e1c2994516';
const DS_ID = '14c9b389-2704-824f-8f74-07078adf2f01';

const schema = {
  'Group by Statuses': { name: 'Group by Statuses', type: 'title' },
  Status: { name: 'Status', type: 'status', groups: { to_do: [{ name: 'Ready for dev' }], in_progress: [{ name: 'In progress' }] } },
  Sprint: { name: 'Sprint', type: 'multi_select', options: [{ name: 'Sprint December 15th Release' }, { name: 'Sprint December 29th Release' }] },
  'Assigned To': { name: 'Assigned To', type: 'person' },
  'Sub-item': { name: 'Sub-item', type: 'relation' },
  'Ticket ID': { name: 'Ticket ID', type: 'auto_increment_id' },
  Type: { name: 'Type', type: 'select', options: [{ name: 'Bug' }] },
  'Customer-facing?': { name: 'Customer-facing?', type: 'checkbox' },
  'Release Date': { name: 'Release Date', type: 'date' },
  'Age (Working Days)': { name: 'Age (Working Days)', type: 'formula' },
};

const properties = {
  'Group by Statuses': 'Compare mode shows tracker match totals',
  Status: 'In progress',
  Sprint: [],
  'Assigned To': ['user://00000000-0000-4000-8000-000000000001'],
  'Sub-item': ['https://app.notion.com/p/4369b3892704817c9c5fdacd2675ac67'],
  'Ticket ID': '503',
  Type: 'Bug',
  'Customer-facing?': '__YES__',
  'date:Release Date:start': '2026-12-15',
  'date:Release Date:is_datetime': 0,
  'Age (Working Days)': 'formulaResult://x/y/z',
  url: `https://app.notion.com/p/${PAGE_HEX}`,
};

const pageFetchText = JSON.stringify({
  metadata: { type: 'page' },
  title: 'Compare mode shows tracker match totals',
  url: `https://app.notion.com/p/${PAGE_HEX}?pvs=204`,
  page_last_edited_at: '2026-12-07T09:04:10.753Z',
  text: [
    `<page url="https://app.notion.com/p/${PAGE_HEX}">`,
    '<ancestor-path>',
    `<parent-data-source url="collection://${DS_ID}" name="NEW Development Board"/>`,
    '<ancestor-2-database url="https://app.notion.com/p/4289b389270480578b8ede6d6ffe0bbc" title="NEW Dev Board"/>',
    '</ancestor-path>',
    '<properties>',
    JSON.stringify(properties),
    '</properties>',
    '<content>',
    '## Steps to reproduce',
    '1. Open <mention url="https://app.notion.com/p/4299b389270481ca8370ee80fd0be437">Two widgets</mention> as <b>owner</b>.',
    '',
    '<image source="notion-file-block://a/b?space_id=c&amp;name=plain-preview.png"></image>',
    '```js',
    'const a = "<b>kept</b>";',
    '```',
    '</content>',
    '</page>',
  ].join('\n'),
});

test('dashedPageId accepts URLs, compact and dashed ids', () => {
  assert.equal(dashedPageId(`https://app.notion.com/p/Some-title-${PAGE_HEX}?pvs=4`), PAGE_ID);
  assert.equal(dashedPageId(PAGE_HEX.toUpperCase()), PAGE_ID);
  assert.equal(dashedPageId(PAGE_ID), PAGE_ID);
});

test('parsePageFetch builds a REST page typed by the data source schema', () => {
  const { page, markdown } = parsePageFetch(pageFetchText, schema);
  assert.equal(page.id, PAGE_ID);
  assert.equal(page.url, `https://app.notion.com/p/${PAGE_HEX}`);
  assert.equal(page.last_edited_time, '2026-12-07T09:04:10.753Z');
  assert.deepEqual(page.parent, {
    type: 'data_source_id',
    data_source_id: DS_ID,
    database_id: '4289b389-2704-8057-8b8e-de6d6ffe0bbc',
  });
  const p = page.properties;
  assert.equal(p['Group by Statuses'].title[0].plain_text, 'Compare mode shows tracker match totals');
  assert.deepEqual(p.Status.status, { name: 'In progress' });
  assert.deepEqual(p.Sprint, { id: 'Sprint', type: 'multi_select', multi_select: [] });
  assert.deepEqual(p['Assigned To'].people, [{ object: 'user', id: '00000000-0000-4000-8000-000000000001' }]);
  assert.deepEqual(p['Sub-item'].relation, [{ id: '4369b389-2704-817c-9c5f-dacd2675ac67' }]);
  assert.equal(p['Ticket ID'].unique_id.number, 503);
  assert.equal(p['Customer-facing?'].checkbox, true);
  assert.deepEqual(p['Release Date'].date, { start: '2026-12-15', end: null });
  assert.equal(p['Age (Working Days)'], undefined, 'formulas are left out');
  assert.match(markdown, /^## Steps to reproduce/);
});

test('markdownToBodyLines turns Notion tags into readable lines and keeps code blocks', () => {
  const { markdown } = parsePageFetch(pageFetchText, schema);
  assert.deepEqual(markdownToBodyLines(markdown), [
    '## Steps to reproduce',
    '1. Open Two widgets (https://app.notion.com/p/4299b389270481ca8370ee80fd0be437) as owner.',
    'Image: plain-preview.png',
    '```js',
    'const a = "<b>kept</b>";',
    '```',
  ]);
});

test('parseDataSourceFetch and restDataSource expose the sprint options', () => {
  const text = JSON.stringify({
    text: `<data-source url="collection://${DS_ID}">\n<data-source-state>\n${JSON.stringify({ name: 'NEW Development Board', schema })}\n</data-source-state>`,
  });
  const dataSource = parseDataSourceFetch(text);
  assert.equal(dataSource.id, DS_ID);
  const rest = restDataSource(dataSource);
  assert.deepEqual(rest.properties.Sprint.multi_select.options.map((option) => option.name), [
    'Sprint December 15th Release',
    'Sprint December 29th Release',
  ]);
  assert.deepEqual(rest.properties.Status.status.options.map((option) => option.name), ['Ready for dev', 'In progress']);
  assert.equal(rest.properties['Assigned To'].type, 'people');
});

test('parseCommentsXml reads authors, dates and text in order', () => {
  const xml = [
    '<discussions total-count="1" shown-count="1">',
    '<discussion id="discussion://p/b/disc-1" comment-count="2">',
    '<comment id="c2" user-url="user://u2/qa@example.com" datetime="2026-12-07T08:24:34Z" image-attached-count="1">Retested: <b>fixed</b>.<br />Thanks &amp; bye</comment>',
    '<comment id="c1" user-url="user://u1/dev@example.com" datetime="2026-12-04T15:37:44Z"><mention url="user://u2/qa@example.com">QA Person</mention> please test</comment>',
    '</discussion>',
    '</discussions>',
  ].join('\n');
  assert.deepEqual(parseCommentsXml(xml), [
    { id: 'c1', createdAt: '2026-12-04T15:37:44Z', discussionId: 'disc-1', createdBy: 'dev@example.com', text: '@QA Person please test', attachedImages: 0 },
    { id: 'c2', createdAt: '2026-12-07T08:24:34Z', discussionId: 'disc-1', createdBy: 'qa@example.com', text: 'Retested: fixed.\nThanks & bye', attachedImages: 1 },
  ]);
});

test('restPropertiesToMcp converts the sprint payloads intake sends', () => {
  assert.deepEqual(
    restPropertiesToMcp({ Sprint: { multi_select: [{ name: 'Sprint December 15th Release' }] }, Lane: { select: { name: 'Interrupt' } } }),
    { Sprint: '["Sprint December 15th Release"]', Lane: 'Interrupt' },
  );
});

test('parseClaudeStream pairs tool calls with their raw results', () => {
  const stream = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't0', name: 'ToolSearch', input: {} }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__notion__notion-fetch', input: { id: 'x' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '{"title":"T"}' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'mcp__notion__notion-get-file-content', input: { file: 'f' } }] } },
    {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't2',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
              { type: 'text', text: '[Image]' },
            ],
          },
        ],
      },
    },
    { type: 'result', result: 'DONE', is_error: false, total_cost_usd: 0.01 },
  ]
    .map((event) => JSON.stringify(event))
    .join('\n');
  const parsed = parseClaudeStream(stream, ['mcp__notion__notion-fetch', 'mcp__notion__notion-get-file-content']);
  assert.equal(parsed.result, 'DONE');
  assert.equal(parsed.isError, false);
  assert.equal(parsed.costUsd, 0.01);
  assert.deepEqual(
    parsed.calls.map((call) => [call.name, call.text, call.images.length]),
    [
      ['mcp__notion__notion-fetch', '{"title":"T"}', 0],
      ['mcp__notion__notion-get-file-content', '[Image]', 1],
    ],
  );
  assert.equal(parsed.calls[1].images[0].data, 'AAAA');
});
