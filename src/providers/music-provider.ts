import type { PlayableSource, SearchResult, Track } from '../core/types.js';

/** Discovery contract. Results may be queueable references without a playable source. */
export interface MusicProvider {
  readonly id: string;
  readonly name: string;
  search(query: string, signal?: AbortSignal): Promise<readonly SearchResult[]>;
}

/** Separate contract for providers that can resolve authorized playable sources. */
export interface PlayableMusicProvider extends MusicProvider {
  resolve(track: Track, signal?: AbortSignal): Promise<PlayableSource>;
}
