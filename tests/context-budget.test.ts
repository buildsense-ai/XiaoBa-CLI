import assert from 'node:assert/strict';
import test from 'node:test';

import { contextBudgetChars, fitMessagesToBudget } from '../src/core/context-budget';

const msg = (role: string, content: string, extra: Record<string, unknown> = {}) => ({ role, content, ...extra }) as any;

test('the budget follows the model window, not a fixed number', () => {
  const small = contextBudgetChars(200_000);
  const large = contextBudgetChars(1_000_000);
  assert.ok(large > small);
  // 1M window, 0.8 ratio, 20% reserve -> 1M * 0.8 - 200k = 600k tokens
  assert.equal(contextBudgetChars(1_000_000), Math.floor(600_000 * 1.5));
  assert.ok(contextBudgetChars(200_000, { ratio: 0.5, reserveTokens: 0 }) < small);
});

test('a conversation that fits is returned untouched', async () => {
  const messages = [msg('user', 'hello'), msg('assistant', 'hi')];
  const result = await fitMessagesToBudget(messages, { contextWindowTokens: 200_000 });

  assert.equal(result.untouched, true);
  assert.equal(result.messages, messages);
});

test('older tool results fold first, newest ones stay', async () => {
  const big = 'x'.repeat(50_000);
  const messages = [
    msg('assistant', 'run 1', { contentBlocks: [{ type: 'tool_result' }], }),
    msg('assistant', 'run 2', { contentBlocks: [{ type: 'tool_result' }] }),
    msg('user', 'and then?'),
  ].map((m, index) => (index < 2 ? { ...m, content: big } : m));

  const result = await fitMessagesToBudget(messages, {
    contextWindowTokens: 20_000, // budget ~ 24k chars
    reserveTokens: 0,
    ratio: 0.8,
    keepToolResults: 1,
  });

  assert.equal(result.stubbedToolResults, 1, 'only the older tool result is folded');
  assert.match(result.messages[0].content, /旧工具输出已折叠/);
  assert.equal(result.messages[2].content, 'and then?', 'the newest turn is intact');
});

test('the summariser is used before dropping history', async () => {
  const messages = Array.from({ length: 8 }, (_, index) => msg('user', 'y'.repeat(10_000)));
  const result = await fitMessagesToBudget(messages, {
    contextWindowTokens: 20_000,
    reserveTokens: 0,
    summarize: (older) => [msg('system', `摘要：${older.length} 条`), ...older.slice(-1)].slice(0, 2),
  });

  assert.equal(result.untouched, false);
  assert.ok(result.droppedMessages <= messages.length);
  assert.ok(result.messages.some((m) => String(m.content).startsWith('摘要')));
});

test('a single oversized message is trimmed only as the last resort', async () => {
  const huge = 'z'.repeat(400_000);
  const result = await fitMessagesToBudget([msg('assistant', huge), msg('user', '继续')], {
    contextWindowTokens: 50_000,
    reserveTokens: 0,
  });

  assert.equal(result.untouched, false);
  assert.ok(result.messages.length >= 1);
  const longest = result.messages.reduce((a, b) => (String(a.content).length > String(b.content).length ? a : b));
  assert.ok(String(longest.content).length < 400_000);
  assert.match(String(longest.content), /已省略/);
});

test('a persisted transcript is trimmed, never shortened by dropping turns', async () => {
  const messages = Array.from({ length: 6 }, (_, index) => msg('user', `${index}:${'q'.repeat(60_000)}`));
  const result = await fitMessagesToBudget(messages, {
    contextWindowTokens: 20_000, // budget ~ 24k chars
    reserveTokens: 0,
    dropOldestTurns: false,
  });

  assert.equal(result.droppedMessages, 0);
  assert.equal(result.messages.length, messages.length, 'no turn disappears');
  assert.ok(result.trimmedChars > 0);
  assert.match(String(result.messages[0].content), /已省略/);
});
