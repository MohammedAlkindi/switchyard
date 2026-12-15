import { describe, expect, it } from 'vitest';
import { parseCodexRollout } from '../codex-parse.js';
import { parseTranscript } from '../parse.js';

// A transcript line can be valid JSON without being an object: `null`, a
// number, a string, an array. Each such line must be skipped like any other
// unreadable line, not crash the parse and with it the whole report.
const NON_OBJECTS = ['null', '42', '"text"', '[]', 'true'];

const claudeLine = JSON.stringify({
  uuid: 'u1',
  timestamp: '2026-12-01T10:00:00Z',
  message: {
    id: 'msg_1',
    model: 'claude-sonnet-4-5',
    usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  },
});

describe('non-object JSON lines', () => {
  it.each(NON_OBJECTS)('Claude Code transcript skips a %s line and keeps the rest', (bad) => {
    const text = [bad, claudeLine].join('\n');
    const stat = parseTranscript(text, { id: 's', project: 'p', isSubagent: false, bytes: text.length });
    expect(stat.turns).toBe(1);
    expect(stat.usage.input).toBe(100);
  });

  it.each(NON_OBJECTS)('Codex rollout skips a %s line without throwing', (bad) => {
    const text = `${bad}\n`;
    expect(() => parseCodexRollout(text, { id: 'x', bytes: text.length })).not.toThrow();
  });
});
