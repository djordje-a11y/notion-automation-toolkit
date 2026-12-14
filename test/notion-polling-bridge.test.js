import test from 'node:test';
import assert from 'node:assert/strict';

import { detectTriggerTransition, shouldWaitForAssignee } from '../scripts/notion-polling-bridge.js';

const config = {
  statusTriggers: [
    { propertyName: 'Status', status: 'In progress' },
    { propertyName: 'Support Status', status: 'In Progress' },
  ],
};

const ready = { Status: 'Ready for dev', 'Support Status': '' };
const inProgress = { Status: 'In progress', 'Support Status': '' };

test('a move into the trigger status is a transition', () => {
  const result = detectTriggerTransition(config, {
    hadPreviousStatus: true,
    previousStatuses: ready,
    currentStatuses: inProgress,
  });
  assert.equal(result.enteredTrigger?.propertyName, 'Status');
});

test('a ticket already in the trigger status does not dispatch again', () => {
  const result = detectTriggerTransition(config, {
    hadPreviousStatus: true,
    previousStatuses: inProgress,
    currentStatuses: inProgress,
  });
  assert.equal(result.enteredTrigger, null);
  assert.equal(result.previousTrigger?.propertyName, 'Status');
});

test('a ticket without a baseline does not dispatch', () => {
  const result = detectTriggerTransition(config, {
    hadPreviousStatus: false,
    previousStatuses: {},
    currentStatuses: inProgress,
  });
  assert.equal(result.enteredTrigger, null);
});

test('a refused dispatch is retried even though the saved status is already the trigger', () => {
  const result = detectTriggerTransition(config, {
    hadPreviousStatus: true,
    previousStatuses: inProgress,
    currentStatuses: inProgress,
    pendingPrevious: ready,
  });
  assert.equal(result.enteredTrigger?.propertyName, 'Status');
  assert.deepEqual(result.previousStatuses, ready);
});

test('a refused dispatch is retried after a restart with no baseline entry', () => {
  const result = detectTriggerTransition(config, {
    hadPreviousStatus: false,
    previousStatuses: {},
    currentStatuses: inProgress,
    pendingPrevious: ready,
  });
  assert.equal(result.enteredTrigger?.propertyName, 'Status');
});

test('a waiting ticket moved out of the trigger status is not dispatched', () => {
  const result = detectTriggerTransition(config, {
    hadPreviousStatus: true,
    previousStatuses: inProgress,
    currentStatuses: ready,
    pendingPrevious: ready,
  });
  assert.equal(result.enteredTrigger, null);
});

test('an unassigned ticket moved into the trigger status waits for its assignee', () => {
  const moved = detectTriggerTransition(config, {
    hadPreviousStatus: true,
    previousStatuses: ready,
    currentStatuses: inProgress,
  });
  assert.equal(shouldWaitForAssignee({ matched: false, awaitingAssignee: true }, moved.enteredTrigger), true);

  // Next poll, after the person assigned themselves: compared against the pre-move statuses.
  const assigned = detectTriggerTransition(config, {
    hadPreviousStatus: true,
    previousStatuses: inProgress,
    currentStatuses: inProgress,
    pendingPrevious: moved.previousStatuses,
  });
  assert.equal(assigned.enteredTrigger?.propertyName, 'Status');
});

test('a ticket assigned to someone else does not wait', () => {
  const moved = detectTriggerTransition(config, {
    hadPreviousStatus: true,
    previousStatuses: ready,
    currentStatuses: inProgress,
  });
  assert.equal(shouldWaitForAssignee({ matched: false, awaitingAssignee: false }, moved.enteredTrigger), false);
});

test('an unassigned ticket that did not just enter the trigger status does not wait', () => {
  assert.equal(shouldWaitForAssignee({ matched: false, awaitingAssignee: true }, null), false);
});
