import type { SearchResult, Track, TrackThumbnail } from '../core/types.js';
import type { MusicProvider } from './music-provider.js';

const API_BASE_URL = 'https://www.googleapis.com/youtube/v3';
const MAX_RESULTS = 10;

export interface YouTubeProviderOptions {
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
}

export type YouTubeApiErrorKind = 'configuration' | 'invalid-key' | 'quota' | 'rate-limit' | 'network' | 'http' | 'malformed-response';

export class YouTubeApiError extends Error {
  constructor(message: string, readonly kind: YouTubeApiErrorKind, options?: ErrorOptions) {
    super(message, options);
    this.name = 'YouTubeApiError';
  }
}

interface SearchSnippet {
  readonly title: string;
  readonly channelTitle: string;
  readonly thumbnails?: unknown;
}

interface SearchEntry {
  readonly videoId: string;
  readonly snippet: SearchSnippet;
}

interface VideoDetails {
  readonly id: string;
  readonly durationMs?: number;
  readonly isPrivate: boolean;
}

export class YouTubeProvider implements MusicProvider {
  readonly id = 'youtube';
  readonly name = 'YouTube';
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: YouTubeProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.YOUTUBE_API_KEY;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async search(query: string, signal?: AbortSignal): Promise<readonly SearchResult[]> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) throw new Error('Search query cannot be empty.');
    if (!this.apiKey?.trim()) {
      throw new YouTubeApiError(
        'YouTube search needs an API key. Set YOUTUBE_API_KEY in your environment or .env file.',
        'configuration',
      );
    }

    const searchPayload = await this.request('search', {
      part: 'snippet',
      type: 'video',
      q: normalizedQuery,
      maxResults: String(MAX_RESULTS),
    }, signal);
    const entries = readSearchEntries(searchPayload);
    if (entries.length === 0) return [];

    const detailPayload = await this.request('videos', {
      part: 'contentDetails,status',
      id: entries.map((entry) => entry.videoId).join(','),
    }, signal);
    const details = readVideoDetails(detailPayload);
    const availableDetails = new Map(details.filter((video) => !video.isPrivate).map((video) => [video.id, video]));

    return entries.flatMap((entry) => {
      const video = availableDetails.get(entry.videoId);
      // videos.list omits videos that became private, deleted, or unavailable after search.
      if (!video) return [];
      const track: Track = {
        id: `youtube:${entry.videoId}`,
        providerId: this.id,
        canonicalReference: `youtube:${entry.videoId}`,
        videoId: entry.videoId,
        title: entry.snippet.title,
        artist: entry.snippet.channelTitle,
        url: `https://www.youtube.com/watch?v=${encodeURIComponent(entry.videoId)}`,
        ...(video.durationMs !== undefined ? { durationMs: video.durationMs } : {}),
        ...(entry.snippet.thumbnails ? { thumbnails: parseThumbnails(entry.snippet.thumbnails) } : {}),
      };
      return [{ track }];
    });
  }

  private async request(
    resource: 'search' | 'videos',
    parameters: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const url = new URL(`${API_BASE_URL}/${resource}`);
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
    url.searchParams.set('key', this.apiKey!);

    let response: Response;
    try {
      response = await this.fetchImpl(url, signal ? { signal } : {});
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw new YouTubeApiError(`Could not reach the YouTube Data API: ${errorMessage(error)}`, 'network', { cause: error });
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new YouTubeApiError('YouTube Data API returned malformed JSON.', 'malformed-response', { cause: error });
    }

    const apiError = readApiError(payload);
    if (!response.ok || apiError) {
      throw createApiError(response.status, apiError?.message, apiError?.reasons ?? []);
    }
    return payload;
  }
}

function readSearchEntries(payload: unknown): SearchEntry[] {
  const root = asRecord(payload);
  if (!root || !Array.isArray(root.items)) {
    throw new YouTubeApiError('YouTube search response is missing its items list.', 'malformed-response');
  }

  return root.items.flatMap((item): SearchEntry[] => {
    const record = asRecord(item);
    const id = asRecord(record?.id);
    const snippet = asRecord(record?.snippet);
    const videoIdValue = asNonEmptyString(id?.videoId);
    const videoId = videoIdValue && /^[A-Za-z0-9_-]{11}$/.test(videoIdValue) ? videoIdValue : undefined;
    const title = asNonEmptyString(snippet?.title);
    const channelTitle = asNonEmptyString(snippet?.channelTitle);
    if (!videoId || !title || !channelTitle) return [];
    return [{
      videoId,
      snippet: {
        title,
        channelTitle,
        ...(snippet?.thumbnails !== undefined ? { thumbnails: snippet.thumbnails } : {}),
      },
    }];
  });
}

function readVideoDetails(payload: unknown): VideoDetails[] {
  const root = asRecord(payload);
  if (!root || !Array.isArray(root.items)) {
    throw new YouTubeApiError('YouTube video-details response is missing its items list.', 'malformed-response');
  }

  return root.items.flatMap((item): VideoDetails[] => {
    const record = asRecord(item);
    const id = asNonEmptyString(record?.id);
    if (!id) return [];
    const details = asRecord(record?.contentDetails);
    const status = asRecord(record?.status);
    const duration = asNonEmptyString(details?.duration);
    const durationMs = duration ? parseIsoDurationMs(duration) : undefined;
    return [{
      id,
      isPrivate: status?.privacyStatus === 'private',
      ...(durationMs !== undefined ? { durationMs } : {}),
    }];
  });
}

function parseThumbnails(value: unknown): readonly TrackThumbnail[] {
  const thumbnails = asRecord(value);
  if (!thumbnails) return [];
  return Object.entries(thumbnails).flatMap(([quality, value]) => {
    const thumbnail = asRecord(value);
    const url = asNonEmptyString(thumbnail?.url);
    if (!url) return [];
    return [{
      quality,
      url,
      ...(typeof thumbnail?.width === 'number' ? { width: thumbnail.width } : {}),
      ...(typeof thumbnail?.height === 'number' ? { height: thumbnail.height } : {}),
    }];
  });
}

function parseIsoDurationMs(value: string): number | undefined {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!match) return undefined;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const milliseconds = Math.round((((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000);
  return milliseconds > 0 ? milliseconds : undefined;
}

interface ApiErrorDetails {
  readonly message?: string;
  readonly reasons: readonly string[];
}

function readApiError(payload: unknown): ApiErrorDetails | undefined {
  const error = asRecord(asRecord(payload)?.error);
  if (!error) return undefined;
  const errors = Array.isArray(error.errors) ? error.errors : [];
  const reasons = errors.flatMap((item) => {
    const reason = asNonEmptyString(asRecord(item)?.reason);
    return reason ? [reason] : [];
  });
  const message = asNonEmptyString(error.message);
  return {
    ...(message ? { message } : {}),
    reasons,
  };
}

function createApiError(status: number, message: string | undefined, reasons: readonly string[]): YouTubeApiError {
  if (reasons.some((reason) => reason === 'quotaExceeded' || reason === 'dailyLimitExceeded')) {
    return new YouTubeApiError('YouTube API quota is exhausted. Try again after the quota resets.', 'quota');
  }
  if (status === 429 || reasons.some((reason) => reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded')) {
    return new YouTubeApiError('YouTube API rate limit reached. Wait briefly, then try again.', 'rate-limit');
  }
  if (status === 401 || reasons.some((reason) => reason === 'keyInvalid' || reason === 'invalidCredentials')) {
    return new YouTubeApiError('YOUTUBE_API_KEY is invalid. Check the API key in your environment or .env file.', 'invalid-key');
  }
  if (reasons.includes('accessNotConfigured')) {
    return new YouTubeApiError('YouTube Data API v3 is not enabled for this Google Cloud project.', 'configuration');
  }
  if (status >= 500) {
    return new YouTubeApiError(`YouTube Data API is temporarily unavailable (HTTP ${status}).`, 'http');
  }
  return new YouTubeApiError(`YouTube Data API request failed (HTTP ${status})${message ? `: ${message}` : '.'}`, 'http');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
