import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_PREVIEW_CHARS, PREVIEW_BUDGET_ENV, previewLongOutput, resolvePreviewBudget } from '../src/tools/long-output';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'long-output-test-'));
}

test('short output passes through untouched', () => {
  const result = previewLongOutput('hello', { budgetChars: 100, spillDir: tempDir() });

  assert.equal(result.text, 'hello');
  assert.equal(result.omittedChars, 0);
  assert.equal(result.spillPath, undefined);
});

test('long output keeps head and tail, spills the middle and says where', () => {
  const dir = tempDir();
  const body = `${'A'.repeat(5000)}MIDDLE${'Z'.repeat(5000)}`;
  const result = previewLongOutput(body, { budgetChars: 1000, spillDir: dir, label: 'shell-stdout', now: () => new Date('2026-12-11T02:00:00Z') });

  assert.equal(result.omittedChars, body.length - 1000);
  assert.ok(result.text.startsWith('A'.repeat(800)), 'keeps the head');
  assert.ok(result.text.endsWith('Z'.repeat(200)), 'keeps the tail');
  assert.match(result.text, /已省略 \d+ 字符/);
  assert.ok(result.spillPath, 'spills to a file');
  assert.equal(fs.readFileSync(result.spillPath!, 'utf-8'), body, 'spill keeps every character');
  assert.match(path.basename(result.spillPath!), /^shell-stdout-/);
});

test('a failed spill still returns a usable preview', () => {
  const dir = path.join(tempDir(), 'file-not-directory');
  fs.writeFileSync(dir, 'x');
  const result = previewLongOutput('B'.repeat(4000), { budgetChars: 100, spillDir: dir });

  assert.equal(result.spillPath, undefined);
  assert.match(result.text, /未能落盘/);
  assert.ok(result.text.length < 4000);
});

test('budget comes from the caller, then the env, then the default', () => {
  const previous = process.env[PREVIEW_BUDGET_ENV];
  try {
    delete process.env[PREVIEW_BUDGET_ENV];
    assert.equal(resolvePreviewBudget(), DEFAULT_PREVIEW_CHARS);
    assert.equal(resolvePreviewBudget(1234), 1234);

    process.env[PREVIEW_BUDGET_ENV] = '4321';
    assert.equal(resolvePreviewBudget(), 4321);
    assert.equal(resolvePreviewBudget(1234), 1234, 'an explicit budget wins over the env');
  } finally {
    if (previous === undefined) delete process.env[PREVIEW_BUDGET_ENV];
    else process.env[PREVIEW_BUDGET_ENV] = previous;
  }
});
