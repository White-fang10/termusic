import type { PlayableSource, PlaybackState, Track } from '../core/types.js';
import type { AudioPlayer, AudioPlayerEvent, PlaybackBackendCapabilities, PlaybackDetails } from './audio-player.js';

export interface PlaybackBackendRegistration {
  readonly providerId: string;
  readonly backendId?: string;
  readonly player: AudioPlayer;
}

export interface PlaybackBackendStates {
  readonly providers: Readonly<Record<string, PlaybackState>>;
  readonly local: PlaybackState;
  readonly youtube: PlaybackState;
  readonly activeProvider?: string;
  readonly activeBackend?: string;
}

const FULL_CAPABILITIES: PlaybackBackendCapabilities = {
  play: true, pause: true, resume: true, stop: true, seek: true, volume: true, status: true, position: true,
};
const NO_CAPABILITIES: PlaybackBackendCapabilities = {
  play: false, pause: false, resume: false, stop: false, seek: false, volume: false, status: false, position: false,
};

/** Provider-keyed router with dynamic backend registration. */
export class PlaybackRouter implements AudioPlayer {
  private readonly backends = new Map<string, { readonly backendId: string; readonly player: AudioPlayer; unsubscribe: () => void }>();
  private activeProvider: string | undefined;
  private activeGeneration: number | undefined;
  private generationSequence = 0;
  private configuredVolume: number | undefined;
  private readonly listeners = new Set<(event: AudioPlayerEvent) => void>();

  constructor(registrations: readonly PlaybackBackendRegistration[] = []) {
    for (const registration of registrations) this.registerBackend(registration.providerId, registration.player, registration.backendId);
  }

  registerBackend(providerId: string, player: AudioPlayer, backendId = providerId): void {
    if (!providerId.trim()) throw new Error('A provider ID is required to register a playback backend.');
    if (!backendId.trim()) throw new Error('A backend ID is required to register a playback backend.');
    if (this.backends.has(providerId)) throw new Error(`Playback backend is already registered for provider "${providerId}".`);
    const registration: { readonly backendId: string; readonly player: AudioPlayer; unsubscribe: () => void } = { backendId, player, unsubscribe: () => undefined };
    registration.unsubscribe = player.onEvent((event) => this.forward(providerId, registration, event));
    this.backends.set(providerId, registration);
  }

  hasBackend(providerId: string): boolean { return this.backends.has(providerId); }

  canPlayProvider(providerId: string): boolean {
    const backend = this.backends.get(providerId);
    return Boolean(backend && this.capabilitiesFor(backend.player).play);
  }

  requiresSourceFor(providerId: string): boolean {
    return this.backends.get(providerId)?.player.requiresSource?.() ?? false;
  }

  getCapabilities(providerId = this.activeProvider): PlaybackBackendCapabilities {
    if (!providerId) return NO_CAPABILITIES;
    const backend = this.backends.get(providerId);
    return backend ? this.capabilitiesFor(backend.player) : NO_CAPABILITIES;
  }

  getPlaybackDetails(): PlaybackDetails {
    const backend = this.activeProvider ? this.backends.get(this.activeProvider) : undefined;
    const state = backend && this.getCapabilities(this.activeProvider).status
      ? backend.player.getState()
      : { status: 'idle' as const };
    return {
      ...(this.activeProvider ? { providerId: this.activeProvider } : {}),
      ...(backend ? { backendId: backend.backendId } : {}),
      ...(state.status !== 'idle' ? { trackId: state.track.id } : {}),
      state,
      capabilities: backend ? this.getCapabilities(this.activeProvider) : NO_CAPABILITIES,
    };
  }

  getState(): PlaybackState {
    return this.getPlaybackDetails().state;
  }

  getBackendStates(): PlaybackBackendStates {
    const states: Record<string, PlaybackState> = {};
    for (const [providerId, registration] of this.backends) {
      states[providerId] = this.capabilitiesFor(registration.player).status
        ? registration.player.getState()
        : { status: 'idle' };
    }
    return {
      providers: states,
      local: states['local-files'] ?? { status: 'idle' },
      youtube: states.youtube ?? { status: 'idle' },
      ...(this.activeProvider ? { activeProvider: this.activeProvider } : {}),
      ...(this.activeProvider && this.backends.get(this.activeProvider) ? { activeBackend: this.backends.get(this.activeProvider)!.backendId } : {}),
    };
  }

  getActiveProviderId(): string | undefined { return this.activeProvider; }
  getActiveBackendId(): string | undefined { return this.activeProvider ? this.backends.get(this.activeProvider)?.backendId : undefined; }

  async play(track: Track, source?: PlayableSource, generationId?: number): Promise<number> {
    const registration = this.backends.get(track.providerId);
    if (!registration) throw new Error(`No playback backend is registered for provider "${track.providerId}".`);
    this.requireCapability(registration.player, 'play', 'start playback');
    if ((registration.player.requiresSource?.() ?? false) && !source) {
      throw new Error(`Playback backend "${registration.backendId}" requires a resolved playable source.`);
    }
    const generation = generationId ?? this.generationSequence + 1;
    if (!Number.isSafeInteger(generation) || generation < 1) throw new RangeError('Invalid playback generation ID.');
    this.generationSequence = Math.max(this.generationSequence, generation);

    const previousProvider = this.activeProvider;
    const previous = previousProvider ? this.backends.get(previousProvider) : undefined;
    if (previous && previous !== registration) {
      this.requireCapability(previous.player, 'stop', `switch away from ${previous.backendId}`);
      try {
        await previous.player.stop();
      } catch (error) {
        throw new Error(`Could not stop playback backend "${previous.backendId}"; new playback was not started.`, { cause: error });
      }
    }
    if (this.configuredVolume !== undefined && this.capabilitiesFor(registration.player).volume) {
      await registration.player.setVolume(this.configuredVolume);
    }
    this.activeProvider = track.providerId;
    this.activeGeneration = generation;
    try {
      return await registration.player.play(track, source, generation);
    } catch (error) {
      this.activeProvider = undefined;
      this.activeGeneration = undefined;
      throw error;
    }
  }

  async pause(): Promise<void> { await this.invoke('pause', 'pause playback', (player) => player.pause()); }
  async resume(): Promise<void> { await this.invoke('resume', 'resume playback', (player) => player.resume()); }
  async stop(): Promise<void> {
    const active = this.getActive();
    if (!active) return;
    this.requireCapability(active.player, 'stop', 'stop playback');
    await active.player.stop();
    this.activeGeneration = undefined;
  }
  async setVolume(volume: number): Promise<void> {
    const active = this.activeProvider
      ? this.backends.get(this.activeProvider)
      : [...this.backends.values()].find(({ player }) => this.capabilitiesFor(player).volume);
    if (!active) throw new Error('No playback backend is available for volume control.');
    this.requireCapability(active.player, 'volume', 'set volume');
    this.configuredVolume = volume;
    await active.player.setVolume(volume);
  }
  async seek(timeMs: number): Promise<void> { await this.invoke('seek', 'seek playback', (player) => player.seek(timeMs)); }
  async getPositionMs(): Promise<number> {
    const active = this.getActive();
    if (!active) return 0;
    this.requireCapability(active.player, 'position', 'read playback position');
    return active.player.getPositionMs();
  }

  onEvent(listener: (event: AudioPlayerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    for (const registration of this.backends.values()) registration.unsubscribe();
    const players = [...new Set([...this.backends.values()].map(({ player }) => player))];
    const results = await Promise.allSettled(players.map((player) => player.close()));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;
    this.activeProvider = undefined;
    this.activeGeneration = undefined;
  }

  private getActive(): { readonly backendId: string; readonly player: AudioPlayer } | undefined {
    return this.activeProvider ? this.backends.get(this.activeProvider) : undefined;
  }

  private async invoke(
    capability: 'pause' | 'resume' | 'seek',
    operation: string,
    action: (player: AudioPlayer) => Promise<void>,
  ): Promise<void> {
    const active = this.getActive();
    if (!active) throw new Error('Nothing is playing.');
    this.requireCapability(active.player, capability, operation);
    await action(active.player);
  }

  private capabilitiesFor(player: AudioPlayer): PlaybackBackendCapabilities {
    return player.getCapabilities?.() ?? FULL_CAPABILITIES;
  }

  private requireCapability(player: AudioPlayer, capability: keyof PlaybackBackendCapabilities, operation: string): void {
    if (!this.capabilitiesFor(player)[capability]) {
      const backend = [...this.backends.values()].find((entry) => entry.player === player);
      throw new Error(`Cannot ${operation}: backend "${backend?.backendId ?? 'unknown'}" does not support it in its current state.`);
    }
  }

  private forward(providerId: string, registration: { readonly backendId: string; readonly player: AudioPlayer }, event: AudioPlayerEvent): void {
    if (providerId !== this.activeProvider || this.backends.get(providerId) !== registration) return;
    if (event.type === 'disconnected') {
      this.emit({ ...event, providerId });
      return;
    }
    if (event.playbackId !== this.activeGeneration) return;
    this.emit(event);
  }

  private emit(event: AudioPlayerEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
