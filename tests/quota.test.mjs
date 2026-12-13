import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyQuota, usageArgs } from '../lib/quota.mjs';

test('only supported versions and profiles may read usage', () => {
  for (const version of ['unknown', '0.9.22', '1.5.15', '1.4.99']) assert.throws(() => usageArgs(version));
  assert.throws(() => usageArgs('1.5.30', 'custom'));
  assert.deepEqual(usageArgs('1.5.21'), ['-p', '/usage', '--output-format', 'json', '--print-timeout', '18s']);
  assert.deepEqual(usageArgs('agy 1.5.22'), ['usage', '--json']);
});

test('AGY maps shared models, keeps true zero separate from unknown and discards epoch resets', () => {
  const groups = agyQuota({ num_turns: 0, command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Orchestrator (Carbon)',
      buckets: [{ window: '5h', remaining_fraction: 0.043 }, { window: 'weekly', remaining_fraction: 0 }] },
    { name: 'Claude and GPT models', description: 'Models within this group: Claude Sonnet 5.5',
      buckets: [{ window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
        { window: '5h', remaining_amount: 0 }] },
  ] } } });
  assert.deepEqual(groups[0].modelIds, ['gemini-4-neon', 'gemini-pro-orchestrator']);
  assert.deepEqual(groups[0].windows.map(w => w.remainingPercent), [4.3, 0]);
  assert.deepEqual(groups[1].modelIds, ['claude-sonnet-5-5']);
  assert.deepEqual(groups[1].windows, [{ window: 'weekly', remainingPercent: 100 }]);
  assert.equal(agyQuota({ data: { groups: [{ buckets: [{ window: '5h', remaining_fraction: 0.001 }] }] } })[0].windows[0].remainingPercent, 0.1);
  assert.deepEqual(agyQuota({ groups: [{ buckets: [{ window: '5h', remaining_fraction: null }] }] }), []);
  assert.deepEqual(agyQuota({ num_turns: 1, groups }), []);
});
