import { describe, expect, it, vi } from 'vitest';
import type { MusicProvider } from '../src/providers/music-provider.js';
import { ProviderRegistry } from '../src/providers/provider-registry.js';
import { SoundCloudProvider } from '../src/providers/soundcloud-provider.js';
import { SpotifyProvider } from '../src/providers/spotify-provider.js';
import { PlaybackService } from '../src/application/playback-service.js';
import { QueueEngine } from '../src/core/queue-engine.js';
import type { Track } from '../src/core/types.js';
import { FakeAudioPlayer } from './helpers/fake-audio-player.js';
import { handleCommand } from '../src/cli/command-handler.js';

const noPlayback = { playback: false, pause: false, resume: false, next: false, previous: false, volume: false, playbackStatus: false } as const;
const catalogCapabilities = { ...noPlayback, search: true, metadata: true, trackDuration: true, queueCompatibility: true };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('SoundCloud catalog adapter', () => {
  it('exchanges client credentials and maps playable catalog results to stable references', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json({ access_token: 'sc-token', expires_in: 3600 }))
      .mockResolvedValueOnce(json({ collection: [{ id: 42, urn: 'soundcloud:tracks:42', title: 'Track', duration: 123000, access: 'playable', permalink_url: 'https://soundcloud.com/user/track', metadata_artist: 'Artist', artwork_url: 'https://i1.sndcdn.com/image.jpg' }] }));
    const provider = new SoundCloudProvider({ clientId: 'sc-id', clientSecret: 'sc-secret', fetchImpl });
    const results = await provider.search('  track  ');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const searchUrl = new URL(String(fetchImpl.mock.calls[1]?.[0]));
    expect(searchUrl.pathname).toBe('/tracks');
    expect(searchUrl.searchParams.get('q')).toBe('track');
    expect(results[0]?.track).toMatchObject({ id: 'soundcloud:42', providerId: 'soundcloud', canonicalReference: 'soundcloud:tracks:42', title: 'Track', artist: 'Artist', durationMs: 123000, playbackAvailability: 'available' });
    expect(results[0]?.track).not.toHaveProperty('stream_url');
  });

  it('handles empty, malformed, rate-limited and unauthorized responses without echoing credentials', async () => {
    const tokenFetch = vi.fn().mockResolvedValue(json({ access_token: 'secret-soundcloud-token', expires_in: 3600 }));
    const empty = new SoundCloudProvider({ accessToken: 'secret-soundcloud-token', fetchImpl: vi.fn().mockResolvedValue(json({ collection: [] })) });
    await expect(empty.search('nothing')).resolves.toEqual([]);
    const malformed = new SoundCloudProvider({ accessToken: 'secret-soundcloud-token', fetchImpl: vi.fn().mockResolvedValue(json({ unexpected: [] })) });
    await expect(malformed.search('track')).rejects.toThrow('invalid search response');
    const limited = new SoundCloudProvider({ accessToken: 'secret-soundcloud-token', fetchImpl: vi.fn().mockResolvedValue(json({ errors: [] }, 429)) });
    await expect(limited.search('track')).rejects.toThrow('HTTP 429');
    const denied = new SoundCloudProvider({ clientId: 'id-secret', clientSecret: 'client-secret-value', fetchImpl: vi.fn().mockResolvedValue(json({ error: 'invalid_client' }, 401)) });
    await expect(denied.search('track')).rejects.toThrow('HTTP 401');
    await expect(denied.search('track')).rejects.not.toThrow('client-secret-value');
    const missing = new SoundCloudProvider({ fetchImpl: tokenFetch });
    await expect(missing.search('track')).rejects.toThrow('SOUNDCLOUD_ACCESS_TOKEN');
    expect(tokenFetch).not.toHaveBeenCalled();
  });
});

describe('Spotify catalog adapter', () => {
  it('uses app credentials for catalog search and maps Spotify references and market status', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json({ access_token: 'spotify-token', expires_in: 3600 }))
      .mockResolvedValueOnce(json({ tracks: { items: [{ id: 'sp123', uri: 'spotify:track:sp123', name: 'Track', duration_ms: 210000, is_playable: false, artists: [{ name: 'Artist' }], album: { name: 'Album', images: [{ url: 'https://i.scdn.co/image.jpg', width: 300, height: 300 }], external_urls: { spotify: 'https://open.spotify.com/album/a' } }, external_urls: { spotify: 'https://open.spotify.com/track/sp123' } }] } }));
    const provider = new SpotifyProvider({ clientId: 'sp-id', clientSecret: 'sp-secret', market: 'IN', fetchImpl });
    const results = await provider.search('  track  ');
    const searchUrl = new URL(String(fetchImpl.mock.calls[1]?.[0]));
    expect(searchUrl.origin + searchUrl.pathname).toBe('https://api.spotify.com/v1/search');
    expect(searchUrl.searchParams.get('market')).toBe('IN');
    expect(results[0]?.track).toMatchObject({ id: 'spotify:sp123', providerId: 'spotify', canonicalReference: 'spotify:track:sp123', title: 'Track', artist: 'Artist', album: 'Album', durationMs: 210000, playbackAvailability: 'restricted' });
    expect(results[0]?.track).not.toHaveProperty('audioUrl');
  });

  it('handles empty, malformed, rate-limited and missing-credential cases safely', async () => {
    const empty = new SpotifyProvider({ accessToken: 'short-token', fetchImpl: vi.fn().mockResolvedValue(json({ tracks: { items: [] } })) });
    await expect(empty.search('unknown')).resolves.toEqual([]);
    const malformed = new SpotifyProvider({ accessToken: 'short-token', fetchImpl: vi.fn().mockResolvedValue(json({ nope: true })) });
    await expect(malformed.search('track')).rejects.toThrow('invalid search response');
    const limited = new SpotifyProvider({ accessToken: 'secret-token', fetchImpl: vi.fn().mockResolvedValue(json({}, 429)) });
    await expect(limited.search('track')).rejects.toThrow('HTTP 429');
    await expect(limited.search('track')).rejects.not.toThrow('secret-token');
    const denied = new SpotifyProvider({ clientId: 'id', clientSecret: 'sensitive-client-secret', fetchImpl: vi.fn().mockResolvedValue(json({}, 401)) });
    await expect(denied.search('track')).rejects.toThrow('HTTP 401');
    await expect(denied.search('track')).rejects.not.toThrow('sensitive-client-secret');
    const missing = new SpotifyProvider({ fetchImpl: vi.fn() });
    await expect(missing.search('track')).rejects.toThrow('SPOTIFY_ACCESS_TOKEN');
  });
});

describe('provider registry and mixed-provider queue', () => {
  const descriptor = (id: string, name = id) => ({ id, name, connected: true, capabilities: catalogCapabilities });
  const provider = (id: string): MusicProvider => ({ id, name: id, search: async (q) => [{ track: { id: `${id}:${q}`, providerId: id, title: q, canonicalReference: `${id}:${q}` } }] });

  it('defaults to the first provider, persists selection, and rejects unknown providers', async () => {
    const registry = new ProviderRegistry();
    registry.register(provider('youtube'), { ...descriptor('youtube'), capabilities: { ...catalogCapabilities, playback: true } });
    registry.register(provider('local-files'), { ...descriptor('local-files', 'Local files'), capabilities: { ...noPlayback, search: false, metadata: true, playback: true, pause: true, resume: true, next: true, previous: true, volume: true, playbackStatus: true, trackDuration: false, queueCompatibility: true } });
    registry.register(provider('soundcloud'), descriptor('soundcloud'));
    registry.register(provider('spotify'), descriptor('spotify'));
    expect(registry.list().map(({ id }) => id)).toEqual(['youtube', 'local-files', 'soundcloud', 'spotify']);
    expect(registry.list().find(({ id }) => id === 'local-files')?.capabilities.search).toBe(false);
    expect(registry.getSelected()?.descriptor.id).toBe('youtube');
    registry.select('soundcloud');
    expect((await registry.search('ambient'))[0]?.track.providerId).toBe('soundcloud');
    expect(registry.getSelected()?.descriptor.id).toBe('soundcloud');
    registry.select('spotify');
    expect((await registry.search('jazz'))[0]?.track.providerId).toBe('spotify');
    expect(() => registry.select('unknown')).toThrow('Use /providers');
  });

  it('reports registered providers and lets CLI selection persist into later searches', async () => {
    const registry = new ProviderRegistry();
    registry.register(provider('youtube'), { ...descriptor('youtube', 'YouTube'), capabilities: { ...catalogCapabilities, playback: true } });
    registry.register(provider('local-files'), { ...descriptor('local-files', 'Local files'), capabilities: { ...noPlayback, search: false, metadata: true, playback: true, pause: true, resume: true, next: true, previous: true, volume: true, playbackStatus: true, trackDuration: false, queueCompatibility: true } });
    registry.register(provider('soundcloud'), descriptor('soundcloud', 'SoundCloud'));
    registry.register(provider('spotify'), { ...descriptor('spotify', 'Spotify'), connected: false });
    const playback = new PlaybackService(new FakeAudioPlayer());
    const messages: string[] = [];
    const write = (message: string) => messages.push(message);
    const services = { provider: provider('youtube'), registry, select: async (results: readonly { track: Track }[]) => results[0] };
    await handleCommand('/providers', playback, write, services);
    expect(messages[0]).toContain('youtube (YouTube) - configured');
    expect(messages[0]).toContain('local-files (Local files) - configured');
    expect(messages[0]).toContain('soundcloud (SoundCloud) - configured');
    expect(messages[0]).toContain('spotify (Spotify) - not configured');
    for (const id of ['youtube', 'soundcloud', 'spotify']) {
      await handleCommand(`/provider ${id}`, playback, write, services);
      expect(registry.getSelected()?.descriptor.id).toBe(id);
      if (id !== 'spotify') {
        await handleCommand('/search query', playback, write, services);
        expect(playback.getQueueSnapshot().items.at(-1)?.track.providerId).toBe(id);
      }
    }
    await handleCommand('/provider missing', playback, write, services);
    expect(messages.at(-1)).toContain('Unknown provider "missing". Use /providers');
    expect(registry.getSelected()?.descriptor.id).toBe('spotify');
    await playback.close();
  });

  it('retains mixed provider identity and references, and rejects unsupported playback before resolving a local file', async () => {
    const local: Track = { id: 'local.wav', providerId: 'local-files', title: 'Local', canonicalReference: 'local.wav' };
    const youtube: Track = { id: 'youtube:1', providerId: 'youtube', title: 'Video', canonicalReference: 'youtube:1', videoId: 'abcdefghijk' };
    const soundcloud: Track = { id: 'soundcloud:2', providerId: 'soundcloud', title: 'SC', canonicalReference: 'soundcloud:tracks:2' };
    const spotify: Track = { id: 'spotify:3', providerId: 'spotify', title: 'SP', canonicalReference: 'spotify:track:3' };
    const queue = new QueueEngine({ createId: (() => { let id = 0; return () => `q${++id}`; })() });
    const player = new FakeAudioPlayer();
    const resolveSource = vi.fn(async () => ({ kind: 'file' as const, path: 'local.wav' }));
    const playback = new PlaybackService(player, { queue, resolveSource });
    for (const track of [local, youtube, soundcloud, spotify]) await playback.queueTrackReference(track);
    expect(queue.getSnapshot().items.map(({ track }) => [track.providerId, track.canonicalReference])).toEqual([
      ['local-files', 'local.wav'], ['youtube', 'youtube:1'], ['soundcloud', 'soundcloud:tracks:2'], ['spotify', 'spotify:track:3'],
    ]);
    await expect(playback.playPosition(3)).rejects.toThrow('Playback for soundcloud references is not available');
    expect(resolveSource).not.toHaveBeenCalled();
    await playback.remove(3);
    expect(queue.getSnapshot().items.map(({ track }) => track.providerId)).toEqual(['local-files', 'youtube', 'spotify']);
    await playback.close();
  });
});
