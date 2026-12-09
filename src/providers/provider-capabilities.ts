import type { Track } from '../core/types.js';

export type ProviderCapability =
  | 'search' | 'metadata' | 'playback' | 'pause' | 'resume' | 'next' | 'previous'
  | 'volume' | 'playbackStatus' | 'trackDuration' | 'queueCompatibility';

/** Capability claims are conservative: runtime checks may remove capabilities, never add unsupported ones. */
export interface ProviderCapabilities {
  readonly search: boolean;
  readonly metadata: boolean;
  readonly playback: boolean;
  readonly pause: boolean;
  readonly resume: boolean;
  readonly next: boolean;
  readonly previous: boolean;
  readonly volume: boolean;
  readonly playbackStatus: boolean;
  readonly trackDuration: boolean;
  readonly queueCompatibility: boolean;
}

export interface ProviderDescriptor {
  readonly id: string;
  readonly name: string;
  readonly connected: boolean;
  readonly capabilities: ProviderCapabilities;
  readonly capabilitiesForTrack?: (track: Track) => ProviderCapabilities;
}

export const NO_PLAYBACK_CAPABILITIES: Pick<ProviderCapabilities,
  'playback' | 'pause' | 'resume' | 'next' | 'previous' | 'volume' | 'playbackStatus'> = {
  playback: false, pause: false, resume: false, next: false, previous: false, volume: false, playbackStatus: false,
};
