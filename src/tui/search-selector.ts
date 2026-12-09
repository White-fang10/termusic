import { emitKeypressEvents } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { SearchResult } from '../core/types.js';

interface TerminalKey {
  readonly name?: string;
  readonly sequence?: string;
  readonly ctrl?: boolean;
}

export type SelectorInput = Readable & {
  readonly isTTY?: boolean;
  setRawMode?: (enabled: boolean) => void;
};

export function selectSearchResult(
  results: readonly SearchResult[],
  input: SelectorInput,
  output: Writable,
): Promise<SearchResult | undefined> {
  if (results.length === 0) return Promise.resolve(undefined);
  if (input.isTTY !== true || typeof input.setRawMode !== 'function') {
    return Promise.reject(new Error('Interactive search selection requires a terminal.'));
  }

  emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();

  return new Promise((resolve) => {
    let selectedIndex = 0;
    let firstRender = true;
    const render = (): void => {
      if (firstRender) {
        output.write(`${safeText(results[0]?.track.providerId ?? 'Provider')} results - Up/Down move, Enter selects, Q/Escape cancels.\n`);
        firstRender = false;
      } else {
        output.write(`\u001b[${results.length}A`);
      }
      for (const [index, result] of results.entries()) {
        const marker = index === selectedIndex ? '> ' : '  ';
        const channel = result.track.artist ? ` - ${safeText(result.track.artist)}` : '';
        const row = `${marker}${safeText(result.track.title)}${channel}`;
        output.write(`\r\u001b[2K${index === selectedIndex ? `\u001b[7m${row}\u001b[0m` : row}\n`);
      }
    };
    const finish = (result: SearchResult | undefined): void => {
      input.removeListener('keypress', onKeypress);
      input.setRawMode?.(false);
      input.resume();
      output.write('\n');
      resolve(result);
    };
    const onKeypress = (_sequence: string | undefined, key: TerminalKey = {}): void => {
      if (key.name === 'up') {
        selectedIndex = (selectedIndex - 1 + results.length) % results.length;
        render();
      } else if (key.name === 'down') {
        selectedIndex = (selectedIndex + 1) % results.length;
        render();
      } else if (key.name === 'return' || key.name === 'enter') {
        finish(results[selectedIndex]);
      } else if (key.name === 'escape' || key.name === 'q' || key.sequence?.toLowerCase() === 'q' || (key.ctrl && key.name === 'c')) {
        finish(undefined);
      }
    };

    input.on('keypress', onKeypress);
    render();
  });
}

function safeText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ');
}
