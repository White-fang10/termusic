import { describe, expect, it, vi } from 'vitest';
import { YouTubeApiError, YouTubeProvider } from '../src/providers/youtube-provider.js';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const searchBody = {
  items: [{
    id: { videoId: 'abcDEF12345' },
    snippet: {
      title: 'A song',
      channelTitle: 'An artist',
      thumbnails: { medium: { url: 'https://i.ytimg.com/vi/abcDEF12345/mqdefault.jpg', width: 320, height: 180 } },
    },
  }],
};
const detailsBody = { items: [{ id: 'abcDEF12345', contentDetails: { duration: 'PT3M25S' }, status: { privacyStatus: 'public' } }] };

describe('YouTubeProvider', () => {
  it('uses the official search and videos endpoints and returns reference metadata', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(response(searchBody))
      .mockResolvedValueOnce(response(detailsBody));
    const provider = new YouTubeProvider({ apiKey: 'test-key', fetchImpl });

    const results = await provider.search('  artist song  ');
    const track = results[0]?.track;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const firstUrl = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(firstUrl.origin + firstUrl.pathname).toBe('https://www.googleapis.com/youtube/v3/search');
    expect(firstUrl.searchParams.get('q')).toBe('artist song');
    expect(firstUrl.searchParams.get('type')).toBe('video');
    expect(track).toMatchObject({
      id: 'youtube:abcDEF12345', providerId: 'youtube', videoId: 'abcDEF12345',
      title: 'A song', artist: 'An artist', durationMs: 205_000,
      url: 'https://www.youtube.com/watch?v=abcDEF12345',
    });
    expect(track?.thumbnails?.[0]).toMatchObject({ quality: 'medium', width: 320 });
    expect(track).not.toHaveProperty('audioUrl');
  });

  it('returns no results without requesting video details', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response({ items: [] }));
    await expect(new YouTubeProvider({ apiKey: 'test-key', fetchImpl }).search('unknown')).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects empty queries and missing keys with helpful errors', async () => {
    const provider = new YouTubeProvider({ apiKey: '', fetchImpl: vi.fn() });
    await expect(provider.search('  ')).rejects.toThrow('Search query cannot be empty');
    await expect(provider.search('song')).rejects.toMatchObject({ kind: 'configuration' });
  });

  it('classifies invalid keys, exhausted quota and rate limits', async () => {
    const failing = (body: unknown, status: number) => new YouTubeProvider({
      apiKey: 'test-key', fetchImpl: vi.fn().mockResolvedValue(response(body, status)),
    }).search('song');
    await expect(failing({ error: { message: 'bad key', errors: [{ reason: 'keyInvalid' }] } }, 400))
      .rejects.toMatchObject({ kind: 'invalid-key' });
    await expect(failing({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403))
      .rejects.toMatchObject({ kind: 'quota' });
    await expect(failing({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, 403))
      .rejects.toMatchObject({ kind: 'rate-limit' });
    await expect(failing({ error: { message: 'slow down' } }, 429))
      .rejects.toMatchObject({ kind: 'rate-limit' });
  });

  it('reports network failures and malformed API payloads', async () => {
    const network = new YouTubeProvider({ apiKey: 'test-key', fetchImpl: vi.fn().mockRejectedValue(new Error('offline')) });
    await expect(network.search('song')).rejects.toMatchObject({ kind: 'network' });

    const malformed = new YouTubeProvider({ apiKey: 'test-key', fetchImpl: vi.fn().mockResolvedValue(response({ nope: true })) });
    await expect(malformed.search('song')).rejects.toMatchObject({ kind: 'malformed-response' });
  });

  it('skips malformed, private and no-longer-available videos', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(response({ items: [
        ...searchBody.items,
        { id: { videoId: 'private11111' }, snippet: { title: 'Private', channelTitle: 'Channel' } },
        { id: { videoId: 'bad' }, snippet: { title: '', channelTitle: 'Channel' } },
      ] }))
      .mockResolvedValueOnce(response({ items: [
        ...detailsBody.items,
        { id: 'private11111', status: { privacyStatus: 'private' }, contentDetails: { duration: 'PT2M' } },
      ] }));
    const results = await new YouTubeProvider({ apiKey: 'test-key', fetchImpl }).search('song');
    expect(results.map(({ track }) => track.videoId)).toEqual(['abcDEF12345']);
  });

  it('uses a helpful error type for API failures', async () => {
    const provider = new YouTubeProvider({
      apiKey: 'test-key',
      fetchImpl: vi.fn().mockResolvedValue(response({ error: { message: 'server issue' } }, 503)),
    });
    await expect(provider.search('song')).rejects.toBeInstanceOf(YouTubeApiError);
  });
});
