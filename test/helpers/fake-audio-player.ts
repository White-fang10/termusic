import type { AudioPlayer, AudioPlayerEvent } from '../../src/audio/audio-player.js';
import type { PlayableSource, PlaybackState, Track } from '../../src/core/types.js';

export class FakeAudioPlayer implements AudioPlayer {
  state: PlaybackState = { status: 'idle' };
  positionMs = 0;
  nextPlaybackId = 1;
  forceAutoplayBlocked = false;
  sourceRequired = false;
  readonly playCalls: Array<{ track: Track; source?: PlayableSource; playbackId: number }> = [];
  readonly calls: string[] = [];
  private readonly listeners = new Set<(event: AudioPlayerEvent) => void>();

  async play(track: Track, source?: PlayableSource, generationId?: number): Promise<number> {
    const playbackId = generationId ?? this.nextPlaybackId++;
    this.nextPlaybackId = Math.max(this.nextPlaybackId, playbackId + 1);
    this.playCalls.push({ track, ...(source ? { source } : {}), playbackId });
    this.calls.push(`play:${track.id}`);
    this.state = track.providerId === 'youtube' && this.forceAutoplayBlocked
      ? { status: 'awaiting-interaction', track }
      : { status: 'playing', track };
    this.positionMs = 0;
    return playbackId;
  }

  async pause(): Promise<void> {
    this.calls.push('pause');
    if (this.state.status !== 'idle') this.state = { status: 'paused', track: this.state.track };
  }

  async resume(): Promise<void> {
    this.calls.push('resume');
    if (this.state.status !== 'idle') this.state = { status: 'playing', track: this.state.track };
  }

  async stop(): Promise<void> {
    this.calls.push('stop');
    this.state = { status: 'idle' };
  }

  async setVolume(volume: number): Promise<void> {
    this.calls.push(`volume:${volume}`);
  }

  async seek(timeMs: number): Promise<void> {
    this.calls.push(`seek:${timeMs}`);
    this.positionMs = timeMs;
  }

  getState(): PlaybackState {
    return this.state;
  }

  requiresSource(): boolean { return this.sourceRequired; }

  async getPositionMs(): Promise<number> {
    return this.positionMs;
  }

  onEvent(listener: (event: AudioPlayerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.calls.push('close');
    this.state = { status: 'idle' };
  }

  finish(reason: 'eof' | 'error' = 'eof', playbackId?: number): void {
    const current = this.playCalls.at(-1);
    if (!current) return;
    this.state = { status: 'idle' };
    const event: AudioPlayerEvent = {
      type: 'track-ended',
      playbackId: playbackId ?? current.playbackId,
      track: current.track,
      reason,
    };
    for (const listener of this.listeners) listener(event);
  }

  disconnect(error = new Error('test disconnect')): void {
    this.state = { status: 'idle' };
    for (const listener of this.listeners) listener({ type: 'disconnected', error });
  }
}
