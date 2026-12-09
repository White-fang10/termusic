import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { MpvPlayer } from '../src/audio/mpv-player.js';
import { PlaybackService } from '../src/application/playback-service.js';
import type { Track } from '../src/core/types.js';
import type { AudioPlayerEvent } from '../src/audio/audio-player.js';
import { runCli } from '../src/cli/repl.js';

const executablePath = process.env.TERMUSIC_MPV_TEST_PATH;

describe('MpvPlayer IPC integration', () => {
  it.skipIf(!executablePath)('plays, pauses, resumes, sets volume, and stops through IPC', async () => {
    const { directory, audioPath } = await createMediaFixture();

    const player = new MpvPlayer({ executablePath, connectTimeoutMs: 5000 });
    const track: Track = { id: 'silence', providerId: 'local-files', title: 'silence.wav' };
    try {
      await player.play(track, { kind: 'file', path: audioPath });
      expect(player.getState()).toEqual({ status: 'playing', track });

      await player.pause();
      expect(player.getState()).toEqual({ status: 'paused', track });

      await player.resume();
      await player.setVolume(20);
      await player.seek(1500);
      expect(await player.getPositionMs()).toBeGreaterThanOrEqual(1000);
      expect(player.getState()).toEqual({ status: 'playing', track });

      await player.stop();
      expect(player.getState()).toEqual({ status: 'idle' });

      const events: AudioPlayerEvent[] = [];
      const unsubscribe = player.onEvent((event) => events.push(event));
      const shortPath = join(directory, 'short-silence.wav');
      await writeFile(shortPath, createSilentWave(1));
      const shortTrack: Track = { id: 'short', providerId: 'local-files', title: 'short-silence.wav' };
      const shortPlaybackId = await player.play(shortTrack, { kind: 'file', path: shortPath });
      await waitFor(() => events.some((event) => event.type === 'track-ended' && event.playbackId === shortPlaybackId));
      expect(events.find((event) => event.type === 'track-ended')).toMatchObject({
        type: 'track-ended',
        playbackId: shortPlaybackId,
        reason: 'eof',
      });
      expect(player.getState()).toEqual({ status: 'idle' });
      unsubscribe();
    } finally {
      await player.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15000);

  it.skipIf(!executablePath)('keeps accepting commands while MPV is playing', async () => {
    const { directory, audioPath } = await createMediaFixture();
    const input = new PassThrough();
    const output = new PassThrough();
    output.setEncoding('utf8');
    let outputText = '';
    output.on('data', (chunk: string) => { outputText += chunk; });
    const player = new MpvPlayer({ executablePath, connectTimeoutMs: 5000 });
    const playback = new PlaybackService(player);

    try {
      const finished = runCli(input, output, playback);
      input.write(`/play "${audioPath}"\n`);
      await waitFor(() => outputText.includes('Playing: silence.wav'));

      input.write('/pause\n');
      await waitFor(() => outputText.includes('Playback paused.'));
      input.write('/current\n');
      await waitFor(() => outputText.includes('Paused: silence.wav'));

      input.write('/exit\n');
      await finished;
    } finally {
      input.destroy();
      output.destroy();
      await playback.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15000);

  it.skipIf(!executablePath)('advances the queue on a real MPV end-file event', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'termusic-mpv-eof-test-'));
    const shortPath = join(directory, 'short.wav');
    const nextPath = join(directory, 'next.wav');
    await writeFile(shortPath, createSilentWave(1));
    await writeFile(nextPath, createSilentWave(30));
    const player = new MpvPlayer({ executablePath, connectTimeoutMs: 5000 });
    const playback = new PlaybackService(player);

    try {
      await playback.addPath(shortPath);
      await playback.addPath(nextPath);
      await playback.playPosition(1);

      await waitFor(() => {
        const state = playback.getPlaybackState();
        return state.status === 'playing' && state.track.title === 'next.wav';
      });
      expect(playback.getQueueSnapshot().currentPosition).toBe(2);
    } finally {
      await playback.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15000);

  it.skipIf(!executablePath)('reports loss of its IPC connection during playback', async () => {
    const { directory, audioPath } = await createMediaFixture();
    const player = new MpvPlayer({ executablePath, connectTimeoutMs: 5000 });
    const events: AudioPlayerEvent[] = [];
    const unsubscribe = player.onEvent((event) => events.push(event));

    try {
      await player.play({ id: 'silence', providerId: 'local-files', title: 'silence.wav' }, { kind: 'file', path: audioPath });
      const ipc = (player as unknown as { socket?: { destroy(): void } }).socket;
      expect(ipc).toBeDefined();
      ipc?.destroy();

      await waitFor(() => events.some((event) => event.type === 'disconnected'));
      expect(player.getState()).toEqual({ status: 'idle' });
    } finally {
      unsubscribe();
      await player.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15000);
});

async function createMediaFixture(): Promise<{ directory: string; audioPath: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'termusic-mpv-test-'));
  const audioPath = join(directory, 'silence.wav');
  await writeFile(audioPath, createSilentWave(30));
  return { directory, audioPath };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(predicate()).toBe(true);
}

function createSilentWave(durationSeconds: number): Buffer {
  const sampleRate = 8000;
  const channels = 1;
  const bytesPerSample = 2;
  const dataSize = sampleRate * durationSeconds * channels * bytesPerSample;
  const wave = Buffer.alloc(44 + dataSize);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(36 + dataSize, 4);
  wave.write('WAVE', 8);
  wave.write('fmt ', 12);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(channels, 22);
  wave.writeUInt32LE(sampleRate, 24);
  wave.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  wave.writeUInt16LE(channels * bytesPerSample, 32);
  wave.writeUInt16LE(bytesPerSample * 8, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(dataSize, 40);
  return wave;
}
