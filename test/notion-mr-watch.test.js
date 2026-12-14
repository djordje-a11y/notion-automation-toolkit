import test from 'node:test';
import assert from 'node:assert/strict';

import { buildMergeRequestText, messageLinksMr, qaFromMrDescription } from '../scripts/notion-mr-watch.js';

test('qaFromMrDescription prefers How to test over an earlier Verification section', () => {
  const description = [
    '## Problem',
    'Exports failed for large accounts.',
    '',
    '## Change',
    'Stream the export instead of building it in memory.',
    '',
    '## Verification',
    '- Unit tests pass',
    '- Exported 50k rows locally',
    '',
    '## How to test',
    '1. Log in as an admin on acceptance.',
    '2. Export the contacts list.',
    '',
    '## Notes',
    'None.',
  ].join('\n');

  assert.equal(
    qaFromMrDescription(description),
    '1. Log in as an admin on acceptance.\n2. Export the contacts list.',
  );
});

test('qaFromMrDescription falls back to Verification when there is no tester section', () => {
  const description = ['## Change', 'Fix typo.', '', '## Verification', '- Checked the page renders', '', '## Notes', 'None.'].join(
    '\n',
  );

  assert.equal(qaFromMrDescription(description), '- Checked the page renders');
});

test('qaFromMrDescription returns an empty string without a matching section', () => {
  assert.equal(qaFromMrDescription('## Change\nFix typo.'), '');
  assert.equal(qaFromMrDescription(undefined), '');
});

test('messageLinksMr matches the notifier link for this MR only', () => {
  const webUrl = 'https://gitlab.com/group/project/-/merge_requests/39';
  const notifier = {
    text: '*New MR ready for review*',
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `<${webUrl}|!39 fix: something> → \`acceptance\`` } }],
  };
  assert.equal(messageLinksMr(notifier, webUrl), true);
  assert.equal(messageLinksMr({ text: `<${webUrl}1|!391 other>` }, webUrl), false);
  assert.equal(messageLinksMr({ text: 'no link here' }, webUrl), false);
  // Slack escapes "/" inside block JSON.
  const escaped = { blocks: [JSON.parse(JSON.stringify({ t: `<${webUrl}|!39>` }).replace(/\//g, '\\/'))] };
  assert.equal(messageLinksMr({ text: JSON.stringify(escaped) }, webUrl), true);
});

test('buildMergeRequestText tags the merger with the MR number', () => {
  const text = buildMergeRequestText(
    { mergeRequestUserId: 'U123', mergeRequestText: 'is approved, can you please merge it?' },
    { iid: 3932 },
  );
  assert.equal(text, '<@U123> MR !3932 is approved, can you please merge it?');
});

test('parseMcpStatusAnswer reads the STATUS line', async () => {
  const { parseMcpStatusAnswer } = await import('../scripts/notion-mr-watch.js');
  assert.equal(parseMcpStatusAnswer('STATUS: In progress'), 'In progress');
  assert.equal(parseMcpStatusAnswer('Fetched the page.\nSTATUS: "Done(Not released)"'), 'Done(Not released)');
  assert.equal(parseMcpStatusAnswer('STATUS: (none)'), '');
  assert.equal(parseMcpStatusAnswer('FAILED: property not found'), null);
});

test('mergeEntryChanges keeps fields registered while the pass ran', async () => {
  const { mergeEntryChanges } = await import('../scripts/notion-mr-watch.js');
  const before = { iid: '4353', phase: 'deploy', fixRounds: 0, lastPrepareFailure: 'x' };
  const after = { iid: '4353', phase: 'deploy', fixRounds: 1, checkedAt: 't' };
  const saved = { iid: '4353', phase: 'deploy', fixRounds: 0, lastPrepareFailure: 'x', pageId: 'p1' };
  assert.deepEqual(mergeEntryChanges(before, after, saved), {
    iid: '4353',
    phase: 'deploy',
    fixRounds: 1,
    checkedAt: 't',
    pageId: 'p1',
  });
  assert.deepEqual(mergeEntryChanges(before, after, undefined), {
    iid: '4353',
    phase: 'deploy',
    fixRounds: 1,
    checkedAt: 't',
  });
});
