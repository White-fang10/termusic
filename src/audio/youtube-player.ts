import { spawn } from 'node:child_process';
import type { PlayableSource, PlaybackState, Track } from '../core/types.js';
import { YouTubeCompanionServer, type CompanionAck, type CompanionServerOptions, type CompanionStateEvent } from '../youtube/companion-server.js';
import type { AudioPlayer, AudioPlayerEvent, PlaybackBackendCapabilities } from './audio-player.js';

export interface YouTubePlayerOptions {
  readonly companion?: YouTubeCompanionServer;
  readonly companionOptions?: CompanionServerOptions;
  readonly openBrowser?: (url: string) => void;
  readonly connectionTimeoutMs?: number;
  readonly notify?: (message: string) => void;
}

/** Controls the visible YouTube IFrame player through its localhost companion. */
export class YouTubePlayer implements AudioPlayer {
  private readonly companion: YouTubeCompanionServer;
  private readonly openBrowser: (url: string) => void;
  private readonly connectionTimeoutMs: number;
  private readonly notify: (message: string) => void;
  private state: PlaybackState = { status: 'idle' };
  private generationId = 0;
  private volume = 100;
  private browserOpened = false;
  private readonly listeners = new Set<(event: AudioPlayerEvent) => void>();
  private readonly endedGenerations = new Set<number>();
  private readonly unsubscribeState: () => void;
  private readonly unsubscribeConnection: () => void;
  private readonly onStateListener: (state: CompanionStateEvent) => void;
  private readonly onConnectionListener: (connected: boolean) => void;

  constructor(options: YouTubePlayerOptions = {}) {
    this.companion = options.companion ?? new YouTubeCompanionServer(options.companionOptions);
    this.openBrowser = options.openBrowser ?? openSystemBrowser;
    this.connectionTimeoutMs = options.connectionTimeoutMs ?? 90_000;
    this.notify = options.notify ?? (() => undefined);
    this.onStateListener = (event) => this.handleState(event);
    this.onConnectionListener = (connected) => {
      if (!connected) this.browserOpened = false;
      if (!connected && this.state.status !== 'idle') {
        this.state = { status: 'disconnected', track: this.state.track };
        this.emit({ type: 'disconnected', providerId: 'youtube', error: new Error('YouTube companion browser connection was lost.') });
      } else if (connected && this.state.status === 'disconnected') {
        this.state = { status: 'awaiting-interaction', track: this.state.track };
      }
    };
    this.companion.on('state', this.onStateListener);
    this.companion.on('connection', this.onConnectionListener);
    this.unsubscribeState = () => this.companion.removeListener('state', this.onStateListener);
    this.unsubscribeConnection = () => this.companion.removeListener('connection', this.onConnectionListener);
  }

  getState(): PlaybackState {
    return this.state;
  }

  getCapabilities(): PlaybackBackendCapabilities {
    const active = this.state.status !== 'idle';
    const connected = this.companion.isConnected;
    return {
      play: true,
      pause: active && connected,
      resume: active && connected,
      stop: !active || connected,
      seek: active && connected,
      volume: !active || connected,
      status: true,
      position: true,
    };
  }

  onEvent(listener: (event: AudioPlayerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async play(track: Track, _source?: PlayableSource, generationId?: number): Promise<number> {
    if (track.providerId !== 'youtube' || !track.videoId || !/^[A-Za-z0-9_-]{11}$/.test(track.videoId)) {
      throw new Error('YouTube playback requires a YouTube video reference.');
    }
    const generation = generationId ?? this.generationId + 1;
    if (!Number.isSafeInteger(generation) || generation < 1) throw new RangeError('Invalid playback generation ID.');
    this.generationId = generation;
    const currentTrack = track;
    this.state = { status: 'buffering', track, currentTimeMs: 0, ...(track.durationMs !== undefined ? { durationMs: track.durationMs } : {}) };
    try {
      const origin = await this.companion.start();
      if (!this.browserOpened) {
        this.browserOpened = true;
        this.notify(`Opening visible YouTube player at ${origin}. Copy this address into a browser if it does not open automatically.`);
        this.openBrowser(origin);
      }
      await this.companion.waitForBrowser(this.connectionTimeoutMs);
      const ack = await this.companion.sendCommand('play', generation, { videoId: track.videoId, volume: this.volume });
      if (ack.ok && ack.code === 'playing') {
        const current = this.state;
        if (current.status === 'buffering' || current.status === 'awaiting-interaction') {
          this.state = {
            status: 'playing', track: currentTrack,
            ...(current.track.id === track.id && current.currentTimeMs !== undefined ? { currentTimeMs: current.currentTimeMs } : {}),
            ...(track.durationMs !== undefined ? { durationMs: track.durationMs } : {}),
          };
        }
        return generation;
      }
      if (ack.code === 'autoplay-blocked') {
        this.state = { status: 'awaiting-interaction', track, currentTimeMs: 0, ...(track.durationMs !== undefined ? { durationMs: track.durationMs } : {}) };
        return generation;
      }
      throw ackError(ack);
    } catch (error) {
      if (this.generationId === generation && this.state.status === 'buffering') this.state = { status: 'idle' };
      if (!this.companion.isConnected) this.browserOpened = false;
      throw error;
    }
  }

  async pause(): Promise<void> {
    await this.command('pause');
    if (this.state.status !== 'idle') this.state = { status: 'paused', track: this.state.track, ...timeFields(this.state) };
  }

  async resume(): Promise<void> {
    const ack = await this.command('resume');
    if (ack.code === 'autoplay-blocked') {
      if (this.state.status !== 'idle') this.state = { status: 'awaiting-interaction', track: this.state.track, ...timeFields(this.state) };
      return;
    }
    if (!ack.ok || ack.code !== 'playing') throw ackError(ack);
    if (this.state.status === 'awaiting-interaction' || this.state.status === 'buffering') {
      this.state = { status: 'playing', track: this.state.track, ...timeFields(this.state) };
    }
  }

  async stop(): Promise<void> {
    if (this.state.status !== 'idle') await this.command('stop');
    this.state = { status: 'idle' };
  }

  async setVolume(volume: number): Promise<void> {
    if (!Number.isInteger(volume) || volume < 0 || volume > 100) throw new RangeError('Player volume must be an integer from 0 to 100.');
    this.volume = volume;
    if (this.state.status === 'idle') return;
    await this.command('set-volume', { volume });
  }

  async seek(timeMs: number): Promise<void> {
    if (!Number.isFinite(timeMs) || timeMs < 0) throw new RangeError('Seek position must be a non-negative number of milliseconds.');
    await this.command('seek', { timeSeconds: timeMs / 1000 });
  }

  async getPositionMs(): Promise<number> {
    if (this.state.status === 'idle') return 0;
    if (!this.companion.isConnected) return this.state.currentTimeMs ?? 0;
    const ack = await this.command('get-state');
    const time = ack.payload?.currentTimeMs;
    const duration = ack.payload?.durationMs;
    if (typeof time === 'number' && Number.isFinite(time)) {
      this.state = {
        status: this.state.status,
        track: this.state.track,
        currentTimeMs: Math.max(0, time),
        ...(typeof duration === 'number' && duration > 0 ? { durationMs: duration } : {}),
      };
    }
    return typeof time === 'number' && Number.isFinite(time) ? Math.max(0, time) : this.state.currentTimeMs ?? 0;
  }

  async close(): Promise<void> {
    if (this.state.status !== 'idle' && this.companion.isConnected) {
      await this.companion.sendCommand('stop', this.generationId).catch(() => undefined);
    }
    this.unsubscribeState();
    this.unsubscribeConnection();
    await this.companion.close();
    this.state = { status: 'idle' };
  }

  private async command(
    type: 'pause' | 'resume' | 'stop' | 'seek' | 'set-volume' | 'get-state',
    payload: Readonly<Record<string, number>> = {},
  ): Promise<CompanionAck> {
    if (this.state.status === 'idle') throw new Error('No YouTube video is active.');
    if (!this.companion.isConnected) throw new Error('YouTube companion is disconnected; the command was not confirmed.');
    const ack = await this.companion.sendCommand(type, this.generationId, payload);
    if (ack.ok) return ack;
    if (ack.code === 'autoplay-blocked') return ack;
    throw ackError(ack);
  }

  private handleState(event: CompanionStateEvent): void {
    if (event.generationId !== this.generationId || this.state.status === 'idle') return;
    const track = this.state.track;
    if (track.videoId !== event.videoId) return;
    const time = { currentTimeMs: event.currentTimeMs, ...(event.durationMs !== null ? { durationMs: event.durationMs } : {}) };
    if (event.state === 'playing') this.state = { status: 'playing', track, ...time };
    else if (event.state === 'paused') this.state = { status: 'paused', track, ...time };
    else if (event.state === 'buffering' || event.state === 'cued' || event.state === 'unstarted') {
      if (this.state.status !== 'awaiting-interaction') this.state = { status: 'buffering', track, ...time };
      else this.state = { status: 'awaiting-interaction', track, ...time };
    } else if (event.state === 'ended') {
      this.state = { status: 'idle' };
      if (!this.endedGenerations.has(event.generationId)) {
        this.endedGenerations.add(event.generationId);
        if (this.endedGenerations.size > 128) this.endedGenerations.delete(this.endedGenerations.values().next().value as number);
        this.emit({ type: 'track-ended', playbackId: event.generationId, track, reason: 'eof' });
      }
    } else if (event.state === 'error') {
      this.state = { status: 'idle' };
      if (!this.endedGenerations.has(event.generationId)) {
        this.endedGenerations.add(event.generationId);
        this.emit({ type: 'track-ended', playbackId: event.generationId, track, reason: 'error', ...(event.error ? { error: event.error } : {}) });
      }
    }
  }

  private emit(event: AudioPlayerEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

function ackError(ack: CompanionAck): Error {
  const message = typeof ack.payload?.message === 'string' ? ack.payload.message : `YouTube player command failed (${ack.code}).`;
  return new Error(message);
}

function timeFields(state: PlaybackState): { currentTimeMs?: number; durationMs?: number } {
  return {
    ...(state.status !== 'idle' && state.currentTimeMs !== undefined ? { currentTimeMs: state.currentTimeMs } : {}),
    ...(state.status !== 'idle' && state.durationMs !== undefined ? { durationMs: state.durationMs } : {}),
  };
}

function openSystemBrowser(url: string): void {
  const platform = process.platform;
  let child;
  if (platform === 'win32') {
    child = spawn('cmd.exe', ['/d', '/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
  } else if (platform === 'darwin') {
    child = spawn('open', [url], { detached: true, stdio: 'ignore' });
  } else {
    child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  }
  child.on('error', () => undefined);
  child.unref();
}
