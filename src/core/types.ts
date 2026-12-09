export interface Track {
  readonly id: string;
  readonly providerId: string;
  readonly title: string;
  readonly artist?: string;
  readonly album?: string;
  readonly durationMs?: number;
  readonly videoId?: string;
  readonly url?: string;
  readonly thumbnails?: readonly TrackThumbnail[];
  /** Stable provider-native reference. Kept separate from transient playback URLs. */
  readonly canonicalReference?: string;
  readonly playbackAvailability?: 'available' | 'restricted' | 'unknown';
}

export interface TrackThumbnail {
  readonly quality: string;
  readonly url: string;
  readonly width?: number;
  readonly height?: number;
}

export interface SearchResult {
  readonly track: Track;
}

export type PlayableSource =
  | { readonly kind: 'file'; readonly path: string }
  | {
      readonly kind: 'url';
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    };

export type PlaybackState =
  | { readonly status: 'idle' }
  | { readonly status: 'playing' | 'buffering' | 'paused' | 'awaiting-interaction' | 'disconnected'; readonly track: Track; readonly currentTimeMs?: number; readonly durationMs?: number };

export interface QueueItem {
  readonly id: string;
  readonly track: Track;
}

export type RepeatMode = 'off' | 'one' | 'all';
