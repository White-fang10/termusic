import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { PlaybackService } from '../src/application/playback-service.js';
import { runCli } from '../src/cli/repl.js';
import { FakeAudioPlayer } from './helpers/fake-audio-player.js';

describe('runCli', () => {
  it('accepts commands after playback starts and closes cleanly', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const messages: string[] = [];
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => messages.push(chunk));
    const player = new FakeAudioPlayer();
    const playback = new PlaybackService(player, {
      resolveSource: async (track) => ({ kind: 'file', path: track.id }),
    });

    const finished = runCli(input, output, playback);
    input.write('/play song.mp3\n');
    await waitUntil(() => messages.join('').includes('Playing: song.mp3'));
    input.write('/current\n');
    await waitUntil(() => messages.join('').includes('Playing: song.mp3 [0:00] (queue 1/1)'));
    input.write('/exit\n');
    await finished;

    expect(messages.join('')).toContain('Goodbye.');
    expect(player.calls).toContain('close');
  });
});

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(predicate()).toBe(true);
}
