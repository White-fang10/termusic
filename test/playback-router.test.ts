import { describe, expect, it, vi } from 'vitest';
import { PlaybackService } from '../src/application/playback-service.js';
import { PlaybackRouter } from '../src/audio/playback-router.js';
import type { PlaybackBackendCapabilities } from '../src/audio/audio-player.js';
import type { Track } from '../src/core/types.js';
import { FakeAudioPlayer } from './helpers/fake-audio-player.js';

const youtubeTrack: Track = {
  id: 'youtube:video1', providerId: 'youtube', videoId: 'video1', title: 'Video',
  url: 'https://www.youtube.com/watch?v=video1',
};

class MutableCapabilitiesPlayer extends FakeAudioPlayer {
  capabilities: PlaybackBackendCapabilities = {
    play: true, pause: true, resume: true, stop: true, seek: true, volume: true, status: true, position: true,
  };
  getCapabilities(): PlaybackBackendCapabilities { return this.capabilities; }
}

describe('PlaybackRouter', () => {
  it('routes local and YouTube references separately and retains backend state', async () => {
    const local = new FakeAudioPlayer();
    const youtube = new FakeAudioPlayer();
    local.sourceRequired = true;
    const router = new PlaybackRouter([
      { providerId: 'local-files', backendId: 'mpv', player: local },
      { providerId: 'youtube', backendId: 'youtube-browser', player: youtube },
    ]);
    const service = new PlaybackService(router, { resolveSource: async (track) => ({ kind: 'file', path: track.id }) });

    await service.addPath('local.wav');
    await service.queueTrackReference(youtubeTrack);
    await service.playPosition(1);
    const localGeneration = local.playCalls[0]?.playbackId;
    expect(local.playCalls[0]?.source).toEqual({ kind: 'file', path: local.playCalls[0]?.track.id });
    expect(router.getActiveProviderId()).toBe('local-files');

    await service.playPosition(2);
    expect(youtube.playCalls[0]?.track).toBe(youtubeTrack);
    expect(youtube.playCalls[0]?.source).toBeUndefined();
    expect(youtube.playCalls[0]?.playbackId).toBeGreaterThan(localGeneration ?? 0);
    expect(local.calls).toContain('stop');
    expect(router.getState().status).toBe('playing');
    expect(router.getBackendStates().local.status).toBe('idle');
    expect(router.getBackendStates().youtube.status).toBe('playing');

    await service.pause();
    await service.setVolume(42);
    await service.seek(6000);
    expect(youtube.calls).toContain('pause');
    expect(youtube.calls).toContain('volume:42');
    expect(youtube.calls).toContain('seek:6000');
    expect(local.calls).not.toContain('pause');
    expect(local.calls).not.toContain('volume:42');

    await service.close();
  });

  it('advances once on a routed YouTube completion event', async () => {
    const local = new FakeAudioPlayer();
    const youtube = new FakeAudioPlayer();
    local.sourceRequired = true;
    const router = new PlaybackRouter([
      { providerId: 'local-files', backendId: 'mpv', player: local },
      { providerId: 'youtube', backendId: 'youtube-browser', player: youtube },
    ]);
    const service = new PlaybackService(router, { resolveSource: async (track) => ({ kind: 'file', path: track.id }) });
    await service.queueTrackReference(youtubeTrack);
    await service.addPath('next.wav');
    await service.playPosition(1);
    youtube.finish('eof');
    youtube.finish('eof');

    await vi.waitFor(() => expect(local.playCalls).toHaveLength(1));
    expect(local.playCalls[0]?.track.title).toBe('next.wav');
    expect(service.getQueueSnapshot().currentPosition).toBe(2);
    await service.close();
  });

  it('registers provider backends dynamically, rejects duplicates, and reports missing registrations', async () => {
    const router = new PlaybackRouter();
    const extra = new FakeAudioPlayer();
    router.registerBackend('custom-provider', extra, 'custom-player');
    expect(router.hasBackend('custom-provider')).toBe(true);
    expect(router.getCapabilities('custom-provider').play).toBe(true);
    expect(() => router.registerBackend('custom-provider', new FakeAudioPlayer())).toThrow('already registered');
    await expect(router.play({ id: 'missing:1', providerId: 'missing', title: 'Missing' })).rejects.toThrow('No playback backend is registered');
    await router.close();
  });

  it('enforces live backend capability changes without calling unsupported methods', async () => {
    const backend = new MutableCapabilitiesPlayer();
    const router = new PlaybackRouter([{ providerId: 'youtube', backendId: 'test-youtube', player: backend }]);
    await router.play(youtubeTrack);
    backend.capabilities = { ...backend.capabilities, pause: false, seek: false, volume: false, position: false };

    await expect(router.pause()).rejects.toThrow('does not support it in its current state');
    await expect(router.seek(1000)).rejects.toThrow('does not support it in its current state');
    await expect(router.setVolume(25)).rejects.toThrow('does not support it in its current state');
    await expect(router.getPositionMs()).rejects.toThrow('does not support it in its current state');
    expect(backend.calls).not.toContain('pause');
    expect(backend.calls).not.toContain('seek:1000');
    expect(backend.calls).not.toContain('volume:25');

    backend.capabilities = { ...backend.capabilities, pause: true };
    await router.pause();
    expect(backend.calls).toContain('pause');
    await router.close();
  });

  it('clears the queue without calling an unavailable stop operation', async () => {
    const backend = new MutableCapabilitiesPlayer();
    const router = new PlaybackRouter([{ providerId: 'provider-x', backendId: 'remote-x', player: backend }]);
    const messages: string[] = [];
    const service = new PlaybackService(router, { notify: (message) => messages.push(message) });
    const track: Track = { id: 'x:1', providerId: 'provider-x', title: 'Remote reference' };
    await service.queueTrackReference(track);
    await service.playPosition(1);
    backend.capabilities = { ...backend.capabilities, stop: false };
    await service.clearQueue();
    expect(service.getQueueSnapshot().items).toEqual([]);
    expect(backend.calls).not.toContain('stop');
    expect(messages.join(' ')).toContain('cannot stop playback in its current state');
    await service.close();
  });

  it('preserves queue next and previous across providers and includes route identity in current status', async () => {
    const local = new FakeAudioPlayer();
    const youtube = new FakeAudioPlayer();
    const router = new PlaybackRouter([
      { providerId: 'local-files', backendId: 'mpv', player: local },
      { providerId: 'youtube', backendId: 'youtube-browser', player: youtube },
    ]);
    const service = new PlaybackService(router, { resolveSource: async (track) => ({ kind: 'file', path: track.id }) });
    await service.addPath('local.wav');
    await service.queueTrackReference(youtubeTrack);
    await service.playPosition(1);
    expect(await service.next()).toBe(true);
    expect(router.getPlaybackDetails()).toMatchObject({ providerId: 'youtube', backendId: 'youtube-browser', state: { track: youtubeTrack } });
    expect(await service.getCurrentSummary()).toContain('backend: youtube-browser');
    expect(await service.previous()).toBe('played');
    expect(router.getActiveProviderId()).toBe('local-files');
    await service.close();
  });

  it('ignores completion events from inactive playback sessions', async () => {
    const local = new FakeAudioPlayer();
    const youtube = new FakeAudioPlayer();
    const router = new PlaybackRouter([
      { providerId: 'local-files', player: local },
      { providerId: 'youtube', player: youtube },
    ]);
    const service = new PlaybackService(router, { resolveSource: async (track) => ({ kind: 'file', path: track.id }) });
    await service.addPath('one.wav');
    await service.queueTrackReference(youtubeTrack);
    await service.addPath('three.wav');
    await service.playPosition(1);
    const oldPlaybackId = local.playCalls[0]!.playbackId;
    await service.playPosition(2);

    local.finish('eof', oldPlaybackId);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.getQueueSnapshot().currentPosition).toBe(2);
    expect(local.playCalls).toHaveLength(1);

    youtube.finish('eof');
    await vi.waitFor(() => expect(local.playCalls).toHaveLength(2));
    expect(local.playCalls.at(-1)?.track.title).toBe('three.wav');
    await service.close();
  });
});
