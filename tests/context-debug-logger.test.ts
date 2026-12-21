import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ContextDebugLogger } from '../src/utils/context-debug-logger';

test('SDK debug dumps redact provider hidden thinking blocks', () => {
  const previous = process.env.CONTEXT_DEBUG;
  process.env.CONTEXT_DEBUG = 'true';
  const requestId = `redact42-${Date.now()}`;
  const debugDir = path.resolve('logs/context-debug');

  try {
    ContextDebugLogger.dumpSdkBoundary('before', requestId, {
      params: {
        messages: [{
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hidden chain text', signature: 'sig_secret' },
            { type: 'redacted_thinking', data: 'opaque_secret' },
            { type: 'openai_reasoning', reasoning_content: 'hidden OpenAI reasoning text' },
            { type: 'tool_use', name: 'catsco_compute', input: { mode: 'ecs', action: 'software_resolve', software_name: 'private-package' } },
            { type: 'function_call', name: 'catsco_compute', arguments: JSON.stringify({ mode: 'ecs', action: 'software_fetch', software_id: 'private-id' }) },
          ],
        }],
        apiKey: 'sk-secret-debug-value',
        token: 'plain-token-should-not-leak',
        headers: { Authorization: 'Bearer cats_svc_debug_should_not_leak' },
        toolInput: { password: 'plain-password-should-not-leak' },
        toolArgs: 'api_key=tool-secret-token password=debug-pass',
      },
    });

    const file = fs.readdirSync(debugDir).find(name =>
      name.includes('_sdk_before_redact42')
    );
    assert.ok(file, 'expected SDK debug dump file');
    const content = fs.readFileSync(path.join(debugDir, file), 'utf-8');

    assert.match(content, /redacted hidden thinking/);
    assert.match(content, /redacted hidden reasoning/);
    assert.match(content, /redacted thinking signature/);
    assert.match(content, /redacted thinking data/);
    assert.doesNotMatch(content, /hidden chain text/);
    assert.doesNotMatch(content, /hidden OpenAI reasoning text/);
    assert.doesNotMatch(content, /sig_secret/);
    assert.doesNotMatch(content, /opaque_secret/);
    assert.doesNotMatch(content, /sk-secret-debug-value/);
    assert.doesNotMatch(content, /plain-token-should-not-leak/);
    assert.doesNotMatch(content, /cats_svc_debug_should_not_leak/);
    assert.doesNotMatch(content, /plain-password-should-not-leak/);
    assert.doesNotMatch(content, /tool-secret-token/);
    assert.doesNotMatch(content, /debug-pass/);
    assert.match(content, /software_resolve/);
    assert.match(content, /software_fetch/);
    assert.doesNotMatch(content, /private-package|private-id/);

    fs.unlinkSync(path.join(debugDir, file));
  } finally {
    if (previous === undefined) {
      delete process.env.CONTEXT_DEBUG;
    } else {
      process.env.CONTEXT_DEBUG = previous;
    }
  }
});
