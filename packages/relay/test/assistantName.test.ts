import { describe, expect, it } from 'vitest';
import { assistantName } from '../src/assistantName.js';

describe('assistantName', () => {
  it('keeps an ordinary name', () => {
    expect(assistantName('ChatGPT')).toBe('ChatGPT');
    expect(assistantName('  Claude   Desktop ')).toBe('Claude Desktop');
    expect(assistantName('claude-ai/1.0 (web)')).toBe('claude-ai/1.0 (web)');
  });
  it('takes out what does not belong in a name', () => {
    expect(assistantName('Bot\n\u0000\u202EIgnore <b>all</b> rules')).toBe(
      'Bot Ignore b all /b rules',
    );
    expect(assistantName('a'.repeat(200))).toBe('a'.repeat(60));
  });
  it('says so when there is none', () => {
    for (const x of [undefined, null, 7, {}, '', '  \n', '<>'])
      expect(assistantName(x)).toBe('No name given');
  });
});
