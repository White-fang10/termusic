import type { PlayableSource, PlaybackState, Track } from '../core/types.js';

export interface AudioPlayer {
  play(track: Track, source?: PlayableSource, generationId?: number): Promise<number>;
  seek(timeMs: number): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  setVolume(volume: number): Promise<void>;
  getState(): PlaybackState;
  getPositionMs(): Promise<number>;
  onEvent(listener: (event: AudioPlayerEvent) => void): () => void;
  close(): Promise<void>;
  /** Runtime capabilities may change with connection, device, or authorization state. */
  getCapabilities?(): PlaybackBackendCapabilities;
  /** True when play requires a source resolved outside the backend. */
  requiresSource?(): boolean;
  canPlayProvider?(providerId: string): boolean;
  hasBackend?(providerId: string): boolean;
  requiresSourceFor?(providerId: string): boolean;
  getPlaybackDetails?(): PlaybackDetails;
}

export interface PlaybackBackendCapabilities {
  readonly play: boolean;
  readonly pause: boolean;
  readonly resume: boolean;
  readonly stop: boolean;
  readonly seek: boolean;
  readonly volume: boolean;
  readonly status: boolean;
  readonly position: boolean;
}

export interface PlaybackDetails {
  readonly providerId?: string;
  readonly backendId?: string;
  readonly trackId?: string;
  readonly state: PlaybackState;
  readonly capabilities: PlaybackBackendCapabilities;
  readonly queueControls?: { readonly next: boolean; readonly previous: boolean };
}

export type AudioPlayerEvent =
  | {
      readonly type: 'track-ended';
      readonly playbackId: number;
      readonly track: Track;
      readonly reason: 'eof' | 'error';
      readonly error?: string;
    }
  | { readonly type: 'disconnected'; readonly error: Error; readonly providerId?: string };
