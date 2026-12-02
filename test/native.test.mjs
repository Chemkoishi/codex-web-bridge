import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scanHistory, snapshot } from '../agent/native.mjs';

const entry = (type, payload) => JSON.stringify({ type, payload }) + '\n';
const event = (type, turn_id, fields = {}) => entry('event_msg', { type, turn_id, ...fields });
const reply = (role, phase, text) => entry('response_item', {
  type: 'message', role, phase, content: [{ type: 'output_text', text }],
});

test('history requires a new final message and completion for the same turn', (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-history-'));
  context.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'history.jsonl');
  const marker = 'CODEX-BRIDGE-RESULT 03d5fc8bb6d44cf79f98f559df6b19d2';
  const final = 'Verified the project path.\n' + marker;
  writeFileSync(path, event('task_started', 'old') + reply('assistant', 'final_answer', final) +
    event('task_complete', 'old', { last_agent_message: final }));
  let cursor = snapshot(path);
  appendFileSync(path, event('task_started', 'noise') + reply('user', 'final_answer', final) +
    reply('assistant', 'commentary', final) + event('task_complete', 'noise', { last_agent_message: final }));
  let scan = scanHistory(path, cursor, marker);
  assert.equal(scan.found, null);
  cursor = scan.cursor;

  appendFileSync(path, event('task_started', 'new') + reply('assistant', 'final_answer', final));
  scan = scanHistory(path, cursor, marker);
  assert.equal(scan.found, null);
  cursor = scan.cursor;

  const complete = event('task_complete', 'new', { last_agent_message: final });
  appendFileSync(path, event('task_complete', 'other', { last_agent_message: final }) + complete.slice(0, -1));
  scan = scanHistory(path, cursor, marker);
  assert.equal(scan.found, null);
  appendFileSync(path, '\n');
  assert.deepEqual(scanHistory(path, scan.cursor, marker).found, { turnId: 'new', result: final });
  writeFileSync(path, '');
  assert.throws(() => scanHistory(path, scan.cursor, marker), /replaced or truncated/);
});
