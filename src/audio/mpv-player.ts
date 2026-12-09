import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import net, { type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { PlayableSource, PlaybackState, Track } from '../core/types.js';
import type { AudioPlayer, AudioPlayerEvent, PlaybackBackendCapabilities } from './audio-player.js';
import { resolveIpcAddress, resolveMpvExecutable } from './mpv-executable.js';

interface MpvPlayerOptions {
  readonly executablePath?: string;
  readonly connectTimeoutMs?: number;
}

interface IpcResponse {
  readonly event?: string;
  readonly request_id?: number;
  readonly error?: string;
  readonly data?: unknown;
  readonly playlist_entry_id?: number;
  readonly reason?: string;
  readonly file_error?: string;
}

interface ActivePlayback {
  readonly playbackId: number;
  readonly track: Track;
}

interface PendingRequest {
  readonly resolve: (response: IpcResponse) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export class MpvPlayer implements AudioPlayer {
  private readonly executablePath: string;
  private readonly connectTimeoutMs: number;
  private readonly ipcAddress: string;
  private child: ChildProcess | undefined;
  private socket: Socket | undefined;
  private startup: Promise<void> | undefined;
  private reconnecting: Promise<void> | undefined;
  private state: PlaybackState = { status: 'idle' };
  private nextRequestId = 1;
  private inputBuffer = '';
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<(event: AudioPlayerEvent) => void>();
  private readonly entryPlaybacks = new Map<number, ActivePlayback>();
  private readonly completedPlaybackIds = new Set<number>();
  private playbackSequence = 0;
  private activePlayback: ActivePlayback | undefined;
  private candidatePlayback: ActivePlayback | undefined;
  private closing = false;
  private suppressDisconnectEvent = false;
  private disconnectNotified = false;

  constructor(options: MpvPlayerOptions = {}) {
    this.executablePath = options.executablePath ?? resolveMpvExecutable();
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.ipcAddress = resolveIpcAddress();
  }

  getState(): PlaybackState {
    return this.state;
  }

  getCapabilities(): PlaybackBackendCapabilities {
    return { play: true, pause: true, resume: true, stop: true, seek: true, volume: true, status: true, position: true };
  }

  requiresSource(): boolean { return true; }

  async getPositionMs(): Promise<number> {
    if (this.state.status === 'idle' || !this.socket) return 0;
    let response: IpcResponse;
    try {
      response = await this.request(['get_property', 'time-pos']);
    } catch {
      // Some audio-only builds expose the audio clock but not time-pos.
      try {
        response = await this.request(['get_property', 'audio-pts']);
      } catch {
        return 0;
      }
    }
    return typeof response.data === 'number' ? Math.max(0, response.data * 1000) : 0;
  }

  onEvent(listener: (event: AudioPlayerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async play(track: Track, source?: PlayableSource, generationId?: number): Promise<number> {
    if (!source) throw new Error('MPV requires a local playable source.');
    const playbackId = generationId ?? this.playbackSequence + 1;
    this.playbackSequence = Math.max(this.playbackSequence, playbackId);
    const playback = { playbackId, track };
    this.candidatePlayback = playback;
    const sourceName = source.kind === 'file' ? source.path : source.url;
    const loadOptions = source.kind === 'url' && source.headers
      ? { 'http-header-fields': Object.entries(source.headers).map(([key, value]) => `${key}: ${value}`).join(',') }
      : undefined;
    const command: unknown[] = ['loadfile', sourceName, 'replace'];
    if (loadOptions) command.push(-1, loadOptions);
    try {
      await this.request(command);
    } catch (error) {
      if (this.candidatePlayback?.playbackId === playback.playbackId) this.candidatePlayback = undefined;
      throw error;
    }
    this.activePlayback = playback;
    this.state = this.completedPlaybackIds.has(playback.playbackId)
      ? { status: 'idle' }
      : { status: 'playing', track };
    return playback.playbackId;
  }

  async pause(): Promise<void> {
    if (this.state.status === 'idle') throw new Error('Nothing is playing.');
    await this.request(['set_property', 'pause', true]);
    this.state = { status: 'paused', track: this.state.track };
  }

  async resume(): Promise<void> {
    if (this.state.status === 'idle') throw new Error('Nothing is paused. Use /play <path> to start playback.');
    await this.request(['set_property', 'pause', false]);
    this.state = { status: 'playing', track: this.state.track };
  }

  async stop(): Promise<void> {
    if (this.socket) await this.request(['stop']);
    this.state = { status: 'idle' };
  }

  async setVolume(volume: number): Promise<void> {
    if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
      throw new RangeError('Volume must be a number from 0 to 100.');
    }
    await this.request(['set_property', 'volume', volume]);
  }

  async seek(timeMs: number): Promise<void> {
    if (!Number.isFinite(timeMs) || timeMs < 0) throw new RangeError('Seek position must be a non-negative number of milliseconds.');
    if (this.state.status === 'idle') throw new Error('Nothing is playing.');
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.request(['seek', timeMs / 1000, 'absolute']);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 2) await delay(50);
      }
    }
    throw lastError;
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.suppressDisconnectEvent = true;
    try {
      if (this.startup) await this.startup.catch(() => undefined);
      if (this.reconnecting) await this.reconnecting.catch(() => undefined);
      const canSendQuit = Boolean(this.socket);
      if (canSendQuit) await this.request(['quit']).catch(() => undefined);
      this.closing = true;
      const child = this.child;
      this.socket?.end();
      this.socket?.destroy();
      this.socket = undefined;
      if (child && child.exitCode === null && child.signalCode === null) {
        if (canSendQuit) await Promise.race([once(child, 'exit'), delay(1500)]);
        if (child.exitCode === null && child.signalCode === null) await terminateProcessTree(child);
      }
      if (process.platform !== 'win32') await rm(this.ipcAddress, { force: true }).catch(() => undefined);
    } finally {
      this.state = { status: 'idle' };
      this.rejectPending(new Error('MPV player closed.'));
    }
  }

  private async request(command: readonly unknown[]): Promise<IpcResponse> {
    await this.ensureStarted();
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new Error('MPV IPC connection is closed.');

    const requestId = this.nextRequestId++;
    return new Promise<IpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('Timed out waiting for an MPV IPC response.'));
      }, this.connectTimeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      socket.write(`${JSON.stringify({ command, request_id: requestId })}\n`, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error);
      });
    });
  }

  private async ensureStarted(): Promise<void> {
    if (this.closing) throw new Error('MPV player is closed.');
    if (this.socket && !this.socket.destroyed) return;
    if (this.reconnecting) {
      await this.reconnecting;
      if (this.socket && !this.socket.destroyed) return;
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      throw new Error('MPV is running but its IPC connection could not be restored.');
    }
    if (!this.startup) {
      this.startup = this.start().finally(() => {
        this.startup = undefined;
      });
    }
    await this.startup;
  }

  private async start(): Promise<void> {
    const child = spawn(this.executablePath, [
      '--idle=yes',
      '--no-video',
      '--no-terminal',
      '--really-quiet',
      `--input-ipc-server=${this.ipcAddress}`,
    ], { stdio: 'ignore', windowsHide: true });
    this.child = child;
    let spawnError: Error | undefined;
    child.on('error', (error) => { spawnError = error; });

    try {
      const socket = await connectIpc(this.ipcAddress, this.connectTimeoutMs, () => spawnError);
      this.socket = socket;
      this.attachSocket(socket);
      child.once('exit', () => {
        if (this.child !== child) return;
        this.child = undefined;
        this.socket?.destroy();
        this.socket = undefined;
        this.state = { status: 'idle' };
      this.activePlayback = undefined;
      this.candidatePlayback = undefined;
      this.entryPlaybacks.clear();
      const error = new Error('MPV process exited unexpectedly.');
      this.rejectPending(error);
      this.emitDisconnected(error);
      });
    } catch (error) {
      child.kill();
      this.child = undefined;
      throw error;
    }
  }

  private attachSocket(socket: Socket, resetDisconnect = true): void {
    if (resetDisconnect) this.disconnectNotified = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.inputBuffer += chunk;
      let newline = this.inputBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = this.inputBuffer.slice(0, newline).trim();
        this.inputBuffer = this.inputBuffer.slice(newline + 1);
        this.handleResponse(line);
        newline = this.inputBuffer.indexOf('\n');
      }
    });
    socket.on('close', () => {
      if (this.socket === socket) {
        this.handleIpcLoss(socket, new Error('MPV IPC connection closed.'));
      }
    });
    socket.on('error', (error) => {
      this.handleIpcLoss(socket, error);
      socket.destroy();
    });
  }

  private handleResponse(line: string): void {
    let response: IpcResponse;
    try {
      response = JSON.parse(line) as IpcResponse;
    } catch {
      return;
    }
    if (response.event === 'start-file') {
      if (typeof response.playlist_entry_id === 'number' && this.candidatePlayback) {
        this.entryPlaybacks.set(response.playlist_entry_id, this.candidatePlayback);
      }
      return;
    }
    if (response.event === 'end-file') {
      const playback = typeof response.playlist_entry_id === 'number'
        ? this.entryPlaybacks.get(response.playlist_entry_id)
        : this.activePlayback ?? this.candidatePlayback;
      if (typeof response.playlist_entry_id === 'number') {
        this.entryPlaybacks.delete(response.playlist_entry_id);
      }
      if (!playback || (response.reason !== 'eof' && response.reason !== 'error')) return;
      if (this.completedPlaybackIds.has(playback.playbackId)) return;
      this.completedPlaybackIds.add(playback.playbackId);
      if (this.completedPlaybackIds.size > 128) {
        const oldest = this.completedPlaybackIds.values().next().value as number | undefined;
        if (oldest !== undefined) this.completedPlaybackIds.delete(oldest);
      }
      if (this.activePlayback?.playbackId === playback.playbackId
        || this.candidatePlayback?.playbackId === playback.playbackId) {
        this.state = { status: 'idle' };
      }
      this.emit({
        type: 'track-ended',
        playbackId: playback.playbackId,
        track: playback.track,
        reason: response.reason,
        ...(response.file_error ? { error: response.file_error } : {}),
      });
      return;
    }
    if (typeof response.request_id !== 'number') return;
    const request = this.pending.get(response.request_id);
    if (!request) return;
    clearTimeout(request.timer);
    this.pending.delete(response.request_id);
    if (response.error && response.error !== 'success') {
      request.reject(new Error(`MPV command failed: ${response.error}`));
    } else {
      request.resolve(response);
    }
  }

  private rejectPending(error: Error): void {
    for (const [requestId, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(error);
      this.pending.delete(requestId);
    }
  }

  private emit(event: AudioPlayerEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private emitDisconnected(error: Error): void {
    if (this.suppressDisconnectEvent || this.disconnectNotified) return;
    this.disconnectNotified = true;
    this.emit({ type: 'disconnected', error });
  }

  private handleIpcLoss(socket: Socket, error: Error): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.state = { status: 'idle' };
    this.activePlayback = undefined;
    this.candidatePlayback = undefined;
    this.entryPlaybacks.clear();
    this.rejectPending(error);
    this.emitDisconnected(error);
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null || this.closing) return;
    this.reconnecting = this.reconnectExisting(child).finally(() => {
      this.reconnecting = undefined;
    });
  }

  private async reconnectExisting(child: ChildProcess): Promise<void> {
    try {
      const socket = await connectIpc(this.ipcAddress, Math.min(this.connectTimeoutMs, 1500), () => (
        child.exitCode === null ? undefined : new Error('MPV process exited.')
      ));
      if (this.child !== child || child.exitCode !== null) {
        socket.destroy();
        return;
      }
      this.socket = socket;
      this.attachSocket(socket, false);
      await this.request(['stop']);
      this.state = { status: 'idle' };
    } catch {
      // The player process may be exiting; the next command reports if IPC remains unavailable.
    }
  }
}

async function connectIpc(
  address: string,
  timeoutMs: number,
  getSpawnError: () => Error | undefined,
): Promise<Socket> {
  const deadline = Date.now() + timeoutMs;
  let lastError: Error | undefined;
  while (Date.now() < deadline) {
    const spawnError = getSpawnError();
    if (spawnError) throw new Error(`Could not start MPV: ${spawnError.message}`, { cause: spawnError });
    const socket = net.createConnection(address);
    try {
      await once(socket, 'connect');
      return socket;
    } catch (error) {
      socket.destroy();
      lastError = error instanceof Error ? error : new Error(String(error));
      await delay(50);
    }
  }
  throw new Error(`Could not connect to MPV IPC at ${address}: ${lastError?.message ?? 'connection timed out'}`);
}

async function terminateProcessTree(child: ChildProcess): Promise<void> {
  if (process.platform === 'win32' && child.pid !== undefined) {
    const terminator = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await Promise.race([once(terminator, 'exit').catch(() => undefined), delay(2000)]);
  }
  if (child.exitCode === null && child.signalCode === null) child.kill();
  if (child.exitCode === null && child.signalCode === null) {
    await Promise.race([once(child, 'exit'), delay(1500)]);
  }
}
