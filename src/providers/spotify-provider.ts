import type { SearchResult, Track, TrackThumbnail } from '../core/types.js';
import type { MusicProvider } from './music-provider.js';

export interface SpotifyProviderOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly accessToken?: string;
  readonly market?: string;
  readonly fetchImpl?: typeof fetch;
}

/** Spotify catalog adapter only. Spotify's official APIs do not expose a generic audio source for MPV. */
export class SpotifyProvider implements MusicProvider {
  readonly id = 'spotify';
  readonly name = 'Spotify';
  private readonly clientId: string | undefined;
  private readonly clientSecret: string | undefined;
  private readonly accessToken: string | undefined;
  private readonly market: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private cachedToken: { value: string; expiresAt: number } | undefined;

  constructor(options: SpotifyProviderOptions = {}) {
    this.clientId = options.clientId ?? process.env.SPOTIFY_CLIENT_ID;
    this.clientSecret = options.clientSecret ?? process.env.SPOTIFY_CLIENT_SECRET;
    this.accessToken = options.accessToken ?? process.env.SPOTIFY_ACCESS_TOKEN;
    this.market = options.market ?? process.env.SPOTIFY_MARKET;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get configured(): boolean { return Boolean(this.accessToken || (this.clientId && this.clientSecret)); }

  async search(query: string, signal?: AbortSignal): Promise<readonly SearchResult[]> {
    const q = query.trim();
    if (!q) throw new Error('Search query cannot be empty.');
    const token = await this.getToken(signal);
    const url = new URL('https://api.spotify.com/v1/search');
    url.searchParams.set('q', q);
    url.searchParams.set('type', 'track');
    url.searchParams.set('limit', '10');
    if (this.market) url.searchParams.set('market', this.market);
    const response = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, ...(signal ? { signal } : {}) });
    if (!response.ok) throw new Error(`Spotify search failed (HTTP ${response.status}).`);
    const root = obj(await response.json());
    const tracks = obj(root?.tracks);
    if (!Array.isArray(tracks?.items)) throw new Error('Spotify returned an invalid search response.');
    return tracks.items.flatMap((value): SearchResult[] => {
      const item = obj(value);
      const id = str(item?.id);
      const title = str(item?.name);
      if (!id || !title) return [];
      const artists = Array.isArray(item?.artists) ? item.artists.flatMap((artist) => { const name = str(obj(artist)?.name); return name ? [name] : []; }) : [];
      const album = obj(item?.album);
      const images = Array.isArray(album?.images) ? album.images.flatMap((image): TrackThumbnail[] => {
        const data = obj(image); const imageUrl = str(data?.url);
        return imageUrl ? [{ quality: 'album', url: imageUrl, ...(typeof data?.width === 'number' ? { width: data.width } : {}), ...(typeof data?.height === 'number' ? { height: data.height } : {}) }] : [];
      }) : [];
      const uri = str(item?.uri) ?? `spotify:track:${id}`;
      const playable = item?.is_playable;
      const albumName = str(album?.name);
      const spotifyUrl = str(obj(item?.external_urls)?.spotify);
      const track: Track = {
        id: `spotify:${id}`, providerId: this.id, canonicalReference: uri, title,
        ...(artists[0] ? { artist: artists.join(', ') } : {}), ...(albumName ? { album: albumName } : {}),
        ...(typeof item?.duration_ms === 'number' ? { durationMs: item.duration_ms } : {}),
        ...(spotifyUrl ? { url: spotifyUrl } : {}),
        ...(images.length ? { thumbnails: images } : {}),
        playbackAvailability: playable === false ? 'restricted' : playable === true ? 'available' : 'unknown',
      };
      return [{ track }];
    });
  }

  private async getToken(signal?: AbortSignal): Promise<string> {
    if (this.accessToken) return this.accessToken;
    if (this.cachedToken && this.cachedToken.expiresAt > Date.now() + 30_000) return this.cachedToken.value;
    if (!this.clientId || !this.clientSecret) throw new Error('Spotify catalog search requires SPOTIFY_ACCESS_TOKEN or app credentials in SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.');
    const headers = new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' });
    headers.set('Authorization', `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`);
    const response = await this.fetchImpl('https://accounts.spotify.com/api/token', {
      method: 'POST', headers, body: new URLSearchParams({ grant_type: 'client_credentials' }), ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new Error(`Spotify authorization failed (HTTP ${response.status}). Check local app credentials.`);
    const payload = obj(await response.json());
    const value = str(payload?.access_token);
    if (!value) throw new Error('Spotify authorization returned no access token.');
    this.cachedToken = { value, expiresAt: Date.now() + (num(payload?.expires_in) ?? 3600) * 1000 };
    return value;
  }
}

function obj(value: unknown): Record<string, unknown> | undefined { return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function str(value: unknown): string | undefined { return typeof value === 'string' && value.length ? value : undefined; }
function num(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined; }
