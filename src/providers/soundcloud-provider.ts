import type { SearchResult, Track, TrackThumbnail } from '../core/types.js';
import type { MusicProvider } from './music-provider.js';

const API = 'https://api.soundcloud.com';
export interface SoundCloudProviderOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly accessToken?: string;
  readonly fetchImpl?: typeof fetch;
}

/** Official SoundCloud catalog search. This adapter deliberately does not extract or persist stream URLs. */
export class SoundCloudProvider implements MusicProvider {
  readonly id = 'soundcloud';
  readonly name = 'SoundCloud';
  private readonly clientId: string | undefined;
  private readonly clientSecret: string | undefined;
  private readonly accessToken: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private cachedToken: { value: string; expiresAt: number } | undefined;

  constructor(options: SoundCloudProviderOptions = {}) {
    this.clientId = options.clientId ?? process.env.SOUNDCLOUD_CLIENT_ID;
    this.clientSecret = options.clientSecret ?? process.env.SOUNDCLOUD_CLIENT_SECRET;
    this.accessToken = options.accessToken ?? process.env.SOUNDCLOUD_ACCESS_TOKEN;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get configured(): boolean { return Boolean(this.accessToken || (this.clientId && this.clientSecret)); }

  async search(query: string, signal?: AbortSignal): Promise<readonly SearchResult[]> {
    const q = query.trim();
    if (!q) throw new Error('Search query cannot be empty.');
    const token = await this.getToken(signal);
    const url = new URL(`${API}/tracks`);
    url.searchParams.set('q', q);
    url.searchParams.set('limit', '10');
    url.searchParams.set('linked_partitioning', 'true');
    const response = await this.fetchImpl(url, { headers: { Authorization: `OAuth ${token}`, Accept: 'application/json' }, ...(signal ? { signal } : {}) });
    if (!response.ok) throw new Error(`SoundCloud search failed (HTTP ${response.status}).`);
    const body: unknown = await response.json();
    const collection = record(body);
    if (!collection || !Array.isArray(collection.collection)) throw new Error('SoundCloud returned an invalid search response.');
    return collection.collection.flatMap((entry): SearchResult[] => {
      const item = record(entry);
      const id = string(item?.id) ?? (typeof item?.id === 'number' && Number.isSafeInteger(item.id) ? String(item.id) : undefined) ?? string(item?.urn);
      const title = string(item?.title);
      if (!id || !title) return [];
      const user = record(item?.user);
      const artwork = string(item?.artwork_url) ?? string(user?.avatar_url);
      const artist = string(item?.metadata_artist) ?? string(user?.username);
      const permalink = string(item?.permalink_url);
      const durationMs = number(item?.duration);
      const access = string(item?.access);
      const track: Track = {
        id: `soundcloud:${id}`, providerId: this.id, canonicalReference: string(item?.urn) ?? id,
        title, ...(artist ? { artist } : {}), ...(permalink ? { url: permalink } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        playbackAvailability: access === 'blocked' ? 'restricted' : access === 'playable' ? 'available' : 'unknown',
        ...(artwork ? { thumbnails: [{ quality: 'artwork', url: artwork } satisfies TrackThumbnail] } : {}),
      };
      return [{ track }];
    });
  }

  private async getToken(signal?: AbortSignal): Promise<string> {
    if (this.accessToken) return this.accessToken;
    if (this.cachedToken && this.cachedToken.expiresAt > Date.now() + 30_000) return this.cachedToken.value;
    if (!this.clientId || !this.clientSecret) throw new Error('SoundCloud catalog search requires SOUNDCLOUD_ACCESS_TOKEN or app credentials in SOUNDCLOUD_CLIENT_ID and SOUNDCLOUD_CLIENT_SECRET.');
    const headers = new Headers({ 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' });
    headers.set('Authorization', `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`);
    const response = await this.fetchImpl('https://secure.soundcloud.com/oauth/token', {
      method: 'POST', headers, body: new URLSearchParams({ grant_type: 'client_credentials' }), ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new Error(`SoundCloud authorization failed (HTTP ${response.status}). Check local app credentials.`);
    const payload = record(await response.json());
    const value = string(payload?.access_token);
    if (!value) throw new Error('SoundCloud authorization returned no access token.');
    this.cachedToken = { value, expiresAt: Date.now() + (number(payload?.expires_in) ?? 3600) * 1000 };
    return value;
  }
}

function record(value: unknown): Record<string, unknown> | undefined { return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function string(value: unknown): string | undefined { return typeof value === 'string' && value.length ? value : undefined; }
function number(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined; }
