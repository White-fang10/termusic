import { describe, expect, it } from 'vitest';
import { PlaybackService } from '../src/application/playback-service.js';
import { handleCommand } from '../src/cli/command-handler.js';
import { FakeAudioPlayer } from './helpers/fake-audio-player.js';
import type { SearchResult } from '../src/core/types.js';
import { PlaybackRouter } from '../src/audio/playback-router.js';
import type { PlaybackBackendCapabilities } from '../src/audio/audio-player.js';

function createService() {
  const player = new FakeAudioPlayer();
  const service = new PlaybackService(player, {
    resolveSource: async (track) => ({ kind: 'file', path: track.id }),
  });
  return { player, service };
}

describe('handleCommand', () => {
  it('lists queue and playback commands for /help', async () => {
    const { service } = createService();
    const messages: string[] = [];

    expect(await handleCommand('/help', service, (message) => messages.push(message))).toBe('continue');
    expect(messages[0]).toContain('/add <file-path>');
    expect(messages[0]).toContain('/repeat');
    await service.close();
  });

  it('keeps /exit behavior', async () => {
    const { service } = createService();
    const messages: string[] = [];

    expect(await handleCommand('/exit', service, (message) => messages.push(message))).toBe('exit');
    expect(messages).toEqual(['Goodbye.']);
    await service.close();
  });

  it('queues a selected YouTube reference without passing it to the audio player', async () => {
    const { player, service } = createService();
    const messages: string[] = [];
    const selected: SearchResult = {
      track: {
        id: 'youtube:abc', providerId: 'youtube', videoId: 'abc', title: 'Video', artist: 'Channel',
        url: 'https://www.youtube.com/watch?v=abc',
      },
    };
    const search = {
      provider: { id: 'youtube', name: 'YouTube', search: async () => [selected] },
      select: async () => selected,
    };

    await handleCommand('/search ambient music', service, (message) => messages.push(message), search);
    expect(service.getQueueSnapshot().items.map((item) => item.track.videoId)).toEqual(['abc']);
    expect(player.playCalls).toEqual([]);
    expect(messages.join(' ')).toContain('YouTube playback will be added separately');
    await service.close();
  });

  it('reports no search results, cancellation and missing query', async () => {
    const { service } = createService();
    const messages: string[] = [];
    const write = (message: string) => messages.push(message);
    const empty = { provider: { id: 'youtube', name: 'YouTube', search: async () => [] }, select: async () => undefined };
    await handleCommand('/search nothing', service, write, empty);
    expect(messages.pop()).toBe('No YouTube videos found.');
    const cancelled = { provider: { id: 'youtube', name: 'YouTube', search: async () => [{ track: { id: 'y', providerId: 'youtube', title: 'Video' } }] }, select: async () => undefined };
    await handleCommand('/search something', service, write, cancelled);
    expect(messages.pop()).toBe('Search cancelled.');
    await handleCommand('/search', service, write, empty);
    expect(messages.pop()).toBe('Error: Usage: /search <query>');
    await service.close();
  });

  it('does not claim a YouTube video is playing until player confirmation', async () => {
    const { player, service } = createService();
    player.forceAutoplayBlocked = true;
    await service.queueTrackReference({ id: 'youtube:blocked', providerId: 'youtube', videoId: 'blocked1', title: 'Blocked video' });
    const messages: string[] = [];
    await handleCommand('/play 1', service, (message) => messages.push(message));
    expect(messages[0]).toContain('Autoplay was blocked');
    expect(messages[0]).not.toContain('Playing:');
    await service.close();
  });

  it('seeks and clarifies that /volume does not change OS master volume', async () => {
    const { player, service } = createService();
    const messages: string[] = [];
    await handleCommand('/add seek.wav', service, (message) => messages.push(message));
    await handleCommand('/play 1', service, (message) => messages.push(message));
    await handleCommand('/seek 12.5', service, (message) => messages.push(message));
    await handleCommand('/volume 37', service, (message) => messages.push(message));
    expect(player.calls).toContain('seek:12500');
    expect(messages).toContain('MPV player volume set to 37% (operating-system volume is unchanged).');
    await service.close();
  });

  it('supports adding, selecting, queue display, removing, clearing and existing controls', async () => {
    const { player, service } = createService();
    const messages: string[] = [];
    const write = (message: string) => messages.push(message);

    await handleCommand('/add "D:\\Music Files\\one.mp3"', service, write);
    await handleCommand('/add D:\\Music\\two.mp3', service, write);
    await handleCommand('/play 1', service, write);
    await handleCommand('/queue', service, write);
    await handleCommand('/pause', service, write);
    await handleCommand('/volume 35', service, write);
    await handleCommand('/remove 2', service, write);

    expect(service.getQueueSnapshot().items).toHaveLength(1);
    expect(service.getQueueSnapshot().currentPosition).toBe(1);
    expect(messages.some((message) => message.includes('> 1. one.mp3'))).toBe(true);
    expect(player.calls).toContain('pause');
    expect(player.calls).toContain('volume:35');

    await handleCommand('/clear', service, write);
    expect(service.getQueueSnapshot().items).toEqual([]);
    expect(player.calls).toContain('stop');
    await service.close();
  });

  it('preserves direct /play <path> and bare /play resume behavior', async () => {
    const { player, service } = createService();
    const messages: string[] = [];

    await handleCommand('/play "C:\\Music\\song one.flac"', service, (message) => messages.push(message));
    await handleCommand('/play', service, (message) => messages.push(message));

    expect(player.playCalls[0]?.track.title).toBe('song one.flac');
    expect(player.calls).toContain('resume');
    expect(messages).toContain('Playback resumed.');
    await service.close();
  });

  it('routes next, previous, shuffle and repeat commands through playback services', async () => {
    const { player, service } = createService();
    const messages: string[] = [];
    const write = (message: string) => messages.push(message);

    await handleCommand('/add first.wav', service, write);
    await handleCommand('/add second.wav', service, write);
    await handleCommand('/play 1', service, write);
    await handleCommand('/next', service, write);
    await handleCommand('/prev', service, write);
    await handleCommand('/shuffle', service, write);
    await handleCommand('/repeat', service, write);

    expect(player.playCalls.map((call) => call.track.title)).toEqual(['first.wav', 'second.wav', 'first.wav']);
    expect(messages).toContain('Playing next track.');
    expect(messages).toContain('Playing previous track.');
    expect(messages).toContain('Shuffle enabled.');
    expect(messages).toContain('Repeat: all.');
    await service.close();
  });

  it('reports invalid positions, bad volume values, and unknown commands', async () => {
    const { player, service } = createService();
    const messages: string[] = [];
    const write = (message: string) => messages.push(message);

    await handleCommand('/play 0', service, write);
    await handleCommand('/remove nope', service, write);
    await handleCommand('/volume 101', service, write);
    await handleCommand('/wat', service, write);

    expect(messages[0]).toContain('Queue position must be between');
    expect(messages[1]).toContain('Usage: /remove <number>');
    expect(messages[2]).toBe('Error: Usage: /volume <0-100>');
    expect(messages[3]).toContain('Unknown command: /wat');
    expect(player.playCalls).toEqual([]);
    await service.close();
  });

  it('shows clear command errors when the active backend loses control capabilities', async () => {
    class RestrictedPlayer extends FakeAudioPlayer {
      capabilities: PlaybackBackendCapabilities = { play: true, pause: false, resume: false, stop: false, seek: false, volume: false, status: true, position: false };
      getCapabilities(): PlaybackBackendCapabilities { return this.capabilities; }
    }
    const backend = new RestrictedPlayer();
    const router = new PlaybackRouter([{ providerId: 'remote', backendId: 'remote-device', player: backend }]);
    const service = new PlaybackService(router);
    await service.queueTrackReference({ id: 'remote:1', providerId: 'remote', title: 'Remote track' });
    await service.playPosition(1);
    const messages: string[] = [];
    const write = (message: string) => messages.push(message);

    await handleCommand('/pause', service, write);
    await handleCommand('/seek 2', service, write);
    await handleCommand('/volume 20', service, write);
    await handleCommand('/stop', service, write);
    expect(messages).toHaveLength(4);
    expect(messages.every((message) => message.startsWith('Error: Cannot '))).toBe(true);
    expect(messages.every((message) => message.includes('remote-device'))).toBe(true);
    expect(backend.calls.filter((call) => ['pause', 'seek:2000', 'volume:20', 'stop'].includes(call))).toEqual([]);
    const status = await service.getCurrentSummary();
    expect(status).toContain('provider: remote, backend: remote-device');
    expect(status).toContain('controls unavailable: pause, resume, stop, seek, volume, position');
    await service.close();
  });
});
