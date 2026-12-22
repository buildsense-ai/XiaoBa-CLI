import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationRunner } from '../src/core/conversation-runner';
import type { Message } from '../src/types';
import type { ToolDefinition, ToolExecutor } from '../src/types/tool';

const emptyExecutor: ToolExecutor = {
  getToolDefinitions: () => [],
  executeTool: async () => ({ content: 'unused' }),
};

for (const [label, errorMessage] of [
  ['400001', 'API错误 (400): Input tokens (1700072) exceed the model context limit 1048576. Please shorten the input.'],
  ['InvalidParameter', 'API错误 (400): Input exceeds the context limit (1048568 tokens). Please shorten the input. Request id: 021797904685393c89c'],
]) {
  test(`context-limit 400 (${label}) trims and retries once`, async () => {
    let calls = 0;
    const aiService = {
      async chat(_messages: Message[], _tools: ToolDefinition[]) {
        calls += 1;
        if (calls === 1) throw new Error(errorMessage);
        return {
          content: 'done',
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    };
    const runner = new ConversationRunner(aiService as any, emptyExecutor, { stream: false });
    const result = await runner.run([{ role: 'user', content: 'x'.repeat(2_000) }]);
    assert.equal(result.response, 'done');
    assert.equal(calls, 2);
  });
}
