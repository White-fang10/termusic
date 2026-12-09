import type { AudioPlayer, AudioPlayerEvent } from '../audio/audio-player.js';
import type { PlayableSource, PlaybackState, QueueItem, RepeatMode, Track } from '../core/types.js';
import { QueueEngine, type QueueSnapshot } from '../core/queue-engine.js';
import { createLocalTrack, resolveLocalFile } from '../providers/local-file-source.js';

export type SourceResolver = (track: Track) => Promise<PlayableSource>;

export interface PlaybackCommands {
  addPath(path: string): Promise<QueueItem>;
  queueTrackReference(track: Track): Promise<QueueItem>;
  playPath(path: string): Promise<QueueItem>;
  playPosition(position: number): Promise<QueueItem>;
  remove(position: number): Promise<QueueItem>;
  clearQueue(): Promise<void>;
  next(): Promise<boolean>;
  previous(): Promise<'restarted' | 'played' | 'none'>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  seek(timeMs: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
  toggleShuffle(): Promise<boolean>;
  cycleRepeatMode(): Promise<RepeatMode>;
  getQueueSnapshot(): QueueSnapshot;
  getPlaybackState(): PlaybackState;
  getPlaybackDetails?(): ReturnType<NonNullable<AudioPlayer['getPlaybackDetails']>> | undefined;
  getCurrentSummary(): Promise<string>;
  close(): Promise<void>;
}

export interface PlaybackServiceOptions {
  readonly queue?: QueueEngine;
  readonly resolveSource?: SourceResolver;
  readonly notify?: (message: string) => void;
}

export class PlaybackService implements PlaybackCommands {
  readonly queue: QueueEngine;
  private readonly resolveSource: SourceResolver;
  private readonly notify: (message: string) => void;
  private readonly unsubscribe: () => void;
  private operations = Promise.resolve();
  private activePlaybackId: number | undefined;
  private readonly handledPlaybackIds = new Set<number>();
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(private readonly player: AudioPlayer, options: PlaybackServiceOptions = {}) {
    this.queue = options.queue ?? new QueueEngine();
    this.resolveSource = options.resolveSource ?? resolveLocalFile;
    this.notify = options.notify ?? (() => undefined);
    this.unsubscribe = player.onEvent((event) => {
      void this.enqueue(() => this.handlePlayerEvent(event)).catch((error: unknown) => {
        this.notify(`Playback event error: ${messageOf(error)}`);
      });
    });
  }

  getQueueSnapshot(): QueueSnapshot {
    return this.queue.getSnapshot();
  }

  getPlaybackState(): PlaybackState {
    return this.player.getState();
  }

  getPlaybackDetails() {
    const details = this.player.getPlaybackDetails?.();
    if (!details) return undefined;
    return {
      ...details,
      queueControls: {
        next: this.queue.getNextCandidate('manual') !== undefined,
        previous: this.queue.getPreviousCandidate(0) !== undefined || this.queue.getSnapshot().currentItem !== undefined,
      },
    };
  }

  getCurrentSummary(): Promise<string> {
    return this.enqueue(async () => {
      let state = this.player.getState();
      const initialDetails = this.player.getPlaybackDetails?.();
      if (state.status === 'idle') {
        if (initialDetails?.providerId && !initialDetails.capabilities.status) {
          return `Playback status unavailable (provider: ${initialDetails.providerId}, backend: ${initialDetails.backendId ?? 'unknown'}).`;
        }
        return 'Nothing is playing.';
      }
      let currentTimeMs = state.currentTimeMs;
      const initialCapabilities = initialDetails?.capabilities ?? this.player.getCapabilities?.();
      if (!initialCapabilities || initialCapabilities.position) {
        try {
          currentTimeMs = await this.player.getPositionMs();
          state = this.player.getState();
        } catch {
          // Keep the last synchronized player snapshot if a backend is temporarily unavailable.
        }
      }
      if (state.status === 'idle') return 'Nothing is playing.';
      const snapshot = this.queue.getSnapshot();
      const position = snapshot.currentPosition
        ? ` (queue ${snapshot.currentPosition}/${snapshot.items.length})`
        : '';
      const label = state.status === 'paused' ? 'Paused'
        : state.status === 'buffering' ? 'Buffering'
          : state.status === 'awaiting-interaction' ? 'Waiting for browser interaction'
            : state.status === 'disconnected' ? 'Browser disconnected'
              : 'Playing';
      const time = currentTimeMs !== undefined
        ? ` [${formatTime(currentTimeMs)}${state.durationMs !== undefined ? `/${formatTime(state.durationMs)}` : ''}]`
        : '';
      const playbackDetails = this.getPlaybackDetails();
      const route = playbackDetails?.providerId && playbackDetails.backendId
        ? ` (provider: ${playbackDetails.providerId}, backend: ${playbackDetails.backendId})`
        : '';
      const unavailableControls = playbackDetails
        ? Object.entries(playbackDetails.capabilities).filter(([, supported]) => !supported).map(([name]) => name)
        : [];
      if (playbackDetails?.queueControls?.next === false) unavailableControls.push('next');
      if (playbackDetails?.queueControls?.previous === false) unavailableControls.push('previous');
      const unavailable = unavailableControls.length
        ? ` [controls unavailable: ${unavailableControls.join(', ')}]`
        : '';
      return `${label}: ${state.track.title}${time}${position}${route}${unavailable}`;
    });
  }

  addPath(path: string): Promise<QueueItem> {
    return this.enqueue(async () => {
      const track = createLocalTrack(path);
      await this.resolveSource(track);
      return this.queue.add(track);
    });
  }

  queueTrackReference(track: Track): Promise<QueueItem> {
    return this.enqueue(() => this.queue.add(track));
  }

  playPath(path: string): Promise<QueueItem> {
    return this.enqueue(async () => {
      const track = createLocalTrack(path);
      const source = await this.resolveSource(track);
      const item = this.queue.add(track);
      await this.startPlayback(item, source);
      return item;
    });
  }

  playPosition(position: number): Promise<QueueItem> {
    return this.enqueue(async () => {
      const items = this.queue.getSnapshot().items;
      if (!Number.isInteger(position) || position < 1 || position > items.length) {
        throw new RangeError(`Queue position must be between 1 and ${items.length}.`);
      }
      const item = items[position - 1];
      if (!item) throw new RangeError(`No queue entry at position ${position}.`);
      const source = await this.resolveTrackSource(item.track);
      await this.startPlayback(item, source);
      return item;
    });
  }

  remove(position: number): Promise<QueueItem> {
    return this.enqueue(() => this.queue.remove(position));
  }

  clearQueue(): Promise<void> {
    return this.enqueue(async () => {
      this.queue.clear();
      this.activePlaybackId = undefined;
      const details = this.player.getPlaybackDetails?.();
      if (details?.providerId && !details.capabilities.stop) {
        this.notify(`Queue cleared, but backend "${details.backendId ?? details.providerId ?? 'unknown'}" cannot stop playback in its current state.`);
        return;
      }
      await this.player.stop();
    });
  }

  next(): Promise<boolean> {
    return this.enqueue(() => this.advance('manual'));
  }

  previous(): Promise<'restarted' | 'played' | 'none'> {
    return this.enqueue(async () => {
      const candidate = this.queue.getPreviousCandidate(await this.getPositionForNavigation());
      if (!candidate) return 'none';
      let source: PlayableSource | undefined;
      try {
        source = await this.resolveTrackSource(candidate.item.track);
      } catch (error) {
        this.notify(`Cannot play ${candidate.item.track.title}: ${messageOf(error)}`);
        return 'none';
      }
      await this.startPlayback(candidate.item, source, candidate.restart);
      return candidate.restart ? 'restarted' : 'played';
    });
  }

  pause(): Promise<void> {
    return this.enqueue(() => this.player.pause());
  }

  resume(): Promise<void> {
    return this.enqueue(async () => {
      if (this.player.getState().status !== 'idle') {
        await this.player.resume();
        return;
      }
      const current = this.queue.getSnapshot().currentItem;
      if (!current) {
        await this.player.resume();
        return;
      }
      const source = await this.resolveTrackSource(current.track);
      await this.startPlayback(current, source, true);
    });
  }

  stop(): Promise<void> {
    return this.enqueue(async () => {
      await this.player.stop();
      this.activePlaybackId = undefined;
    });
  }

  setVolume(volume: number): Promise<void> {
    return this.enqueue(() => this.player.setVolume(volume));
  }

  seek(timeMs: number): Promise<void> {
    return this.enqueue(() => this.player.seek(timeMs));
  }

  toggleShuffle(): Promise<boolean> {
    return this.enqueue(() => this.queue.toggleShuffle());
  }

  cycleRepeatMode(): Promise<RepeatMode> {
    return this.enqueue(() => this.queue.cycleRepeatMode());
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.unsubscribe();
    this.closePromise = this.operations.then(() => this.player.close());
    this.operations = this.closePromise.then(() => undefined, () => undefined);
    return this.closePromise;
  }

  private async startPlayback(item: QueueItem, source: PlayableSource | undefined, allowDetached = false): Promise<void> {
    this.activePlaybackId = undefined;
    this.activePlaybackId = await this.player.play(item.track, source);
    this.queue.setCurrent(item, allowDetached);
  }

  private async resolveTrackSource(track: Track): Promise<PlayableSource | undefined> {
    if (this.player.canPlayProvider && !this.player.canPlayProvider(track.providerId)) {
      const reason = this.player.hasBackend?.(track.providerId)
        ? `Playback backend for ${track.providerId} cannot start playback in its current state.`
        : `No playback backend is registered for provider "${track.providerId}".`;
      throw new Error(`${reason} The track remains in the queue.`);
    }
    if (this.player.requiresSourceFor?.(track.providerId)) return this.resolveSource(track);
    // Legacy standalone AudioPlayer instances retain local-file resolution and YouTube references.
    if (!this.player.canPlayProvider && track.providerId === 'local-files') return this.resolveSource(track);
    if (this.player.canPlayProvider) return undefined;
    if (track.providerId === 'youtube') return undefined;
    throw new Error(`Playback for ${track.providerId} references is not available in this build. The track remains in the queue.`);
  }

  private async getPositionForNavigation(): Promise<number> {
    const details = this.player.getPlaybackDetails?.();
    if (details && !details.capabilities.position) return 0;
    const capabilities = this.player.getCapabilities?.();
    if (capabilities && !capabilities.position) return 0;
    return this.player.getPositionMs();
  }

  private async advance(reason: 'manual' | 'natural'): Promise<boolean> {
    const excluded = new Set<string>();
    const count = this.queue.getSnapshot().items.length;
    for (let attempt = 0; attempt < count; attempt += 1) {
      const candidate = this.queue.getNextCandidate(reason, excluded);
      if (!candidate) return false;

      let source: PlayableSource | undefined;
      try {
        source = await this.resolveTrackSource(candidate.track);
      } catch (error) {
        excluded.add(candidate.id);
        this.notify(`Skipping ${candidate.track.title}: ${messageOf(error)}`);
        continue;
      }

      try {
        await this.startPlayback(candidate, source);
        return true;
      } catch (error) {
        throw new Error(`Could not start ${candidate.track.title}: ${messageOf(error)}`, { cause: error });
      }
    }
    return false;
  }

  private async handlePlayerEvent(event: AudioPlayerEvent): Promise<void> {
    if (event.type === 'disconnected') {
      const backendName = event.providerId === 'youtube' ? 'YouTube companion'
        : event.providerId === 'local-files' ? 'MPV'
          : event.providerId ? `${event.providerId} playback backend` : 'MPV';
      this.notify(`${backendName} disconnected: ${event.error.message}`);
      return;
    }
    if (this.handledPlaybackIds.has(event.playbackId)) return;
    if (event.playbackId !== this.activePlaybackId) return;
    this.handledPlaybackIds.add(event.playbackId);
    if (this.handledPlaybackIds.size > 128) {
      const oldest = this.handledPlaybackIds.values().next().value as number | undefined;
      if (oldest !== undefined) this.handledPlaybackIds.delete(oldest);
    }
    this.activePlaybackId = undefined;

    if (event.reason === 'error') {
      this.notify(`Playback failed for ${event.track.title}${event.error ? `: ${event.error}` : '.'}`);
      return;
    }
    const advanced = await this.advance('natural');
    if (!advanced) this.notify('Queue finished.');
  }

  private enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = this.operations.then(() => {
      if (this.closed) throw new Error('Playback service is closed.');
      return operation();
    });
    this.operations = result.then(() => undefined, () => undefined);
    return result;
  }
}

function formatTime(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
