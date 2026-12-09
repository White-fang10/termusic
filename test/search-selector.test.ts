import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { SearchResult } from '../src/core/types.js';
import { selectSearchResult, type SelectorInput } from '../src/tui/search-selector.js';

const results: SearchResult[] = [
  { track: { id: 'youtube:a', providerId: 'youtube', videoId: 'a', title: 'First', artist: 'Channel' } },
  { track: { id: 'youtube:b', providerId: 'youtube', videoId: 'b', title: 'Second' } },
];

function makeTerminal() {
  const input = new PassThrough() as SelectorInput;
  const modes: boolean[] = [];
  input.isTTY = true;
  input.setRawMode = (enabled) => modes.push(enabled);
  const output = new PassThrough();
  let rendered = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => { rendered += chunk; });
  return { input, output, modes, get rendered() { return rendered; } };
}

describe('search selector', () => {
  it('moves with arrow keys and returns the highlighted result on Enter', async () => {
    const terminal = makeTerminal();
    const selection = selectSearchResult(results, terminal.input, terminal.output);
    terminal.input.emit('keypress', '\u001b[B', { name: 'down' });
    terminal.input.emit('keypress', '\r', { name: 'return' });
    await expect(selection).resolves.toBe(results[1]);
    expect(terminal.modes).toEqual([true, false]);
    expect(terminal.rendered).toContain('Second');
  });

  it.each([
    ['q', { name: 'q', sequence: 'q' }],
    ['escape', { name: 'escape', sequence: '\u001b' }],
  ])('cancels on %s and restores terminal mode', async (_label, key) => {
    const terminal = makeTerminal();
    const selection = selectSearchResult(results, terminal.input, terminal.output);
    terminal.input.emit('keypress', key.sequence, key);
    await expect(selection).resolves.toBeUndefined();
    expect(terminal.modes).toEqual([true, false]);
  });

  it('handles non-interactive input clearly', async () => {
    const input = new PassThrough() as SelectorInput;
    await expect(selectSearchResult(results, input, new PassThrough())).rejects.toThrow('requires a terminal');
  });
});
