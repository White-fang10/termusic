import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { PlaybackCommands } from '../application/playback-service.js';
import { handleCommand, type SearchCommandServices } from './command-handler.js';

export function runCli(
  input: Readable,
  output: Writable,
  playback: PlaybackCommands,
  search?: SearchCommandServices,
): Promise<void> {
  return new Promise((resolve) => {
    let terminal = createInterface({ input, output });
    let handoff = false;
    let closing = false;
    let commandQueue = Promise.resolve();

    const finish = (): void => {
      if (closing) return;
      closing = true;
      void commandQueue.catch(() => undefined).then(() => playback.close()).catch((error: unknown) => {
        output.write(`Error closing audio player: ${error instanceof Error ? error.message : String(error)}\n`);
      }).finally(resolve);
    };

    const attach = (): void => {
      terminal = createInterface({ input, output });
      terminal.on('line', (line) => {
        terminal.pause();
        commandQueue = commandQueue.then(async () => {
          const isSearch = /^\/search(?:\s|$)/.test(line.trim());
          if (isSearch && search) {
            handoff = true;
            terminal.close();
            await new Promise<void>((done) => setImmediate(done));
          }
          const result = await handleCommand(line, playback, (message) => output.write(`${message}\n`), search);
          if (result === 'exit') {
            terminal.close();
            finish();
          } else if (!closing) {
            if (handoff) {
              handoff = false;
              attach();
            }
            output.write('> ');
            terminal.resume();
          }
        }).catch((error: unknown) => {
          output.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
          if (handoff && !closing) {
            handoff = false;
            attach();
          }
          terminal.resume();
        });
      });
      terminal.on('close', () => {
        if (!handoff) finish();
      });
    };

    attach();
    output.write('termusic - type /help for commands.\n');
    output.write('> ');
  });
}
