import { basename } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PlaybackService } from '../src/application/playback-service.js';
import { QueueEngine } from '../src/core/queue-engine.js';
import type { Track } from '../src/core/types.js';
import { createLocalTrack } from '../src/providers/local-file-source.js';
import { FakeAudioPlayer } from './helpers/fake-audio-player.js';

function createService(options: { missing?: ReadonlySet<string>; notifications?: string[] } = {}) {
  const player = new FakeAudioPlayer();
  const queue = new QueueEngine();
  const service = new PlaybackService(player, {
    queue,
    resolveSource: async (track) => {
      if (options.missing?.has(basename(track.id))) throw new Error('file is missing');
      return { kind: 'file', path: track.id };
    },
    notify: (message) => options.notifications?.push(message),
  });
  return { player, queue, service };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(predicate()).toBe(true);
}

describe('PlaybackService', () => {
  it('adds and removes entries without interrupting unrelated playback', async () => {
    const { player, service } = createService();
    const first = await service.addPath('one.wav');
    await service.playPosition(1);
    await service.addPath('two.wav');
    await service.remove(2);

    expect(player.playCalls).toHaveLength(1);
    expect(player.calls).not.toContain('stop');
    expect(service.getQueueSnapshot().items).toEqual([first]);
    await service.close();
  });

  it('automatically advances after natural completion', async () => {
    const { player, service } = createService();
    await service.addPath('one.wav');
    await service.addPath('two.wav');
    await service.playPosition(1);

    player.finish();
    await waitFor(() => player.playCalls.length === 2);

    expect(player.playCalls[1]?.track.title).toBe('two.wav');
    expect(service.getQueueSnapshot().currentPosition).toBe(2);
    await service.close();
  });

  it('repeats one track only after natural completion', async () => {
    const { player, service } = createService();
    await service.addPath('one.wav');
    service.queue.setRepeatMode('one');
    await service.playPosition(1);

    player.finish();
    await waitFor(() => player.playCalls.length === 2);

    expect(player.playCalls[1]?.track.id).toBe(player.playCalls[0]?.track.id);
    await service.close();
  });

  it('loops at the end with repeat-all', async () => {
    const { player, service } = createService();
    await service.addPath('one.wav');
    await service.addPath('two.wav');
    service.queue.setRepeatMode('all');
    await service.playPosition(2);

    player.finish();
    await waitFor(() => player.playCalls.length === 2);

    expect(player.playCalls[1]?.track.title).toBe('one.wav');
    await service.close();
  });

  it('does not advance twice for duplicate end events', async () => {
    const { player, service } = createService();
    await service.addPath('one.wav');
    await service.addPath('two.wav');
    await service.playPosition(1);
    const playbackId = player.playCalls[0]!.playbackId;

    player.finish('eof', playbackId);
    player.finish('eof', playbackId);
    await waitFor(() => player.playCalls.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(player.playCalls).toHaveLength(2);
    expect(service.getQueueSnapshot().currentPosition).toBe(2);
    await service.close();
  });

  it('restarts the current track after three seconds and otherwise goes back', async () => {
    const { player, service } = createService();
    await service.addPath('one.wav');
    await service.addPath('two.wav');
    await service.playPosition(2);

    player.positionMs = 3000;
    expect(await service.previous()).toBe('played');
    expect(player.playCalls.at(-1)?.track.title).toBe('one.wav');

    player.positionMs = 3001;
    expect(await service.previous()).toBe('restarted');
    expect(player.playCalls.at(-1)?.track.title).toBe('one.wav');
    await service.close();
  });

  it('rejects missing files without changing the queue or current playback', async () => {
    const { player, service } = createService({ missing: new Set(['missing.wav']) });
    await service.addPath('one.wav');
    await service.playPosition(1);

    await expect(service.addPath('missing.wav')).rejects.toThrow('file is missing');

    expect(service.getQueueSnapshot().items.map((item) => item.track.title)).toEqual(['one.wav']);
    expect(player.playCalls).toHaveLength(1);
    expect(player.getState().status).toBe('playing');
    await service.close();
  });

  it('keeps the queue intact and reports MPV disconnection during playback', async () => {
    const notifications: string[] = [];
    const { player, service } = createService({ notifications });
    await service.addPath('one.wav');
    await service.addPath('two.wav');
    await service.playPosition(1);

    player.disconnect(new Error('pipe closed'));
    await waitFor(() => notifications.some((message) => message.includes('MPV disconnected')));

    expect(player.playCalls).toHaveLength(1);
    expect(service.getQueueSnapshot().items).toHaveLength(2);
    expect(service.getQueueSnapshot().currentPosition).toBe(1);
    await service.close();
  });

  it('clear empties the queue and stops playback', async () => {
    const { player, service } = createService();
    await service.addPath('one.wav');
    await service.playPosition(1);
    await service.clearQueue();

    expect(service.getQueueSnapshot().items).toEqual([]);
    expect(player.getState().status).toBe('idle');
    expect(player.calls).toContain('stop');
    await service.close();
  });

  it('restarts the current queue item when /play resumes from an idle player', async () => {
    const { player, service } = createService();
    await service.addPath('one.wav');
    await service.playPosition(1);
    await service.stop();
    await service.resume();

    expect(player.playCalls).toHaveLength(2);
    expect(player.playCalls[1]?.track.title).toBe('one.wav');
    await service.close();
  });

  it('does not interrupt current playback when a missing next item is skipped', async () => {
    const { player, service } = createService({ missing: new Set(['missing.wav']) });
    await service.addPath('one.wav');
    const missing = createLocalTrack('missing.wav');
    service.queue.add(missing);
    await service.addPath('three.wav');
    await service.playPosition(1);

    expect(await service.next()).toBe(true);

    expect(player.playCalls.at(-1)?.track.title).toBe('three.wav');
    expect(player.calls).not.toContain('stop');
    await service.close();
  });
});
