import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { renderCompanionPage } from './companion-page.js';

export type CompanionCommandType = 'play' | 'pause' | 'resume' | 'stop' | 'seek' | 'set-volume' | 'get-state';
export type CompanionCommandPayload = Readonly<Record<string, string | number>>;

export interface CompanionCommand {
  readonly requestId: string;
  readonly generationId: number;
  readonly expiresAt: number;
  readonly type: CompanionCommandType;
  readonly payload: CompanionCommandPayload;
}

export interface CompanionAck {
  readonly requestId: string;
  readonly generationId: number;
  readonly ok: boolean;
  readonly code: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface CompanionStateEvent {
  readonly generationId: number;
  readonly videoId: string;
  readonly state: 'unstarted' | 'playing' | 'paused' | 'buffering' | 'ended' | 'cued' | 'error';
  readonly currentTimeMs: number;
  readonly durationMs: number | null;
  readonly error?: string;
}

export type CompanionEvent =
  | { readonly type: 'heartbeat'; readonly generationId: number; readonly state: string }
  | { readonly type: 'state'; readonly state: CompanionStateEvent }
  | { readonly type: 'ack'; readonly ack: CompanionAck };

export interface CompanionServerOptions {
  readonly port?: number;
  readonly commandTimeoutMs?: number;
  readonly heartbeatGraceMs?: number;
  readonly maxRequestsPerMinute?: number;
}

interface PendingAck {
  readonly generationId: number;
  readonly commandType: CompanionCommandType;
  readonly resolve: (ack: CompanionAck) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface PollWaiter {
  readonly resolve: (command: CompanionCommand | undefined) => void;
  readonly timer: NodeJS.Timeout;
}

const MAX_BODY_BYTES = 16 * 1024;

/** Loopback-only command bridge. It never logs secrets or request headers. */
export class YouTubeCompanionServer extends EventEmitter {
  private readonly requestedPort: number;
  private readonly commandTimeoutMs: number;
  private readonly heartbeatGraceMs: number;
  private readonly maxRequestsPerMinute: number;
  private readonly token = randomBytes(32).toString('base64url');
  private server: Server | undefined;
  private port: number | undefined;
  private lastHeartbeatAt = 0;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private readonly requestCounts = new Map<string, { start: number; count: number }>();
  private readonly pending = new Map<string, PendingAck>();
  private readonly completed = new Set<string>();
  private readonly commandQueue: CompanionCommand[] = [];
  private readonly pollWaiters: PollWaiter[] = [];
  private closing = false;

  constructor(options: CompanionServerOptions = {}) {
    super();
    this.requestedPort = options.port ?? 0;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 15_000;
    this.heartbeatGraceMs = options.heartbeatGraceMs ?? 120_000;
    this.maxRequestsPerMinute = options.maxRequestsPerMinute ?? 240;
  }

  get isConnected(): boolean {
    return this.lastHeartbeatAt > 0 && Date.now() - this.lastHeartbeatAt < this.heartbeatGraceMs;
  }

  get origin(): string {
    if (this.port === undefined) throw new Error('YouTube companion server has not started.');
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<string> {
    if (this.server) return this.origin;
    if (this.closing) throw new Error('YouTube companion server is closed.');
    const server = createServer((request, response) => {
      void this.handleRequest(request, response).catch(() => {
        if (!response.headersSent) writeJson(response, 500, { error: 'internal error' });
        else response.destroy();
      });
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 15_000;
    server.keepAliveTimeout = 5_000;
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    this.port = (server.address() as AddressInfo).port;
    this.heartbeatTimer = setInterval(() => {
      if (this.lastHeartbeatAt > 0 && Date.now() - this.lastHeartbeatAt >= this.heartbeatGraceMs) {
        this.lastHeartbeatAt = 0;
        this.emit('connection', false);
      }
    }, Math.max(10, Math.min(5000, Math.floor(this.heartbeatGraceMs / 3))));
    this.heartbeatTimer.unref();
    return this.origin;
  }

  async waitForBrowser(timeoutMs = 90_000): Promise<void> {
    if (this.isConnected) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeListener('connection', onConnection);
        reject(new Error('YouTube companion did not connect. Open the local player page in a browser and try again.'));
      }, timeoutMs);
      const onConnection = (connected: boolean): void => {
        if (!connected) return;
        clearTimeout(timer);
        this.removeListener('connection', onConnection);
        resolve();
      };
      this.on('connection', onConnection);
    });
  }

  async sendCommand(
    type: CompanionCommandType,
    generationId: number,
    payload: CompanionCommandPayload = {},
  ): Promise<CompanionAck> {
    if (!Number.isSafeInteger(generationId) || generationId < 1) throw new RangeError('Invalid playback generation ID.');
    if (!this.server) await this.start();
    if (!this.isConnected) await this.waitForBrowser();
    const requestId = randomUUID();
    const command: CompanionCommand = { requestId, generationId, expiresAt: Date.now() + this.commandTimeoutMs, type, payload };
    validateCommand(command);
    if (this.pending.has(requestId) || this.completed.has(requestId)) throw new Error('Duplicate companion request ID.');

    const ack = new Promise<CompanionAck>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        const queuedIndex = this.commandQueue.findIndex((command) => command.requestId === requestId);
        if (queuedIndex >= 0) this.commandQueue.splice(queuedIndex, 1);
        reject(new Error(`Timed out waiting for YouTube player acknowledgement (${type}).`));
      }, this.commandTimeoutMs);
      this.pending.set(requestId, { generationId, commandType: type, resolve, reject, timer });
    });
    const waiter = this.pollWaiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(command);
    } else {
      this.commandQueue.push(command);
    }
    return ack;
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('YouTube companion server closed.'));
    }
    this.pending.clear();
    for (const waiter of this.pollWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(undefined);
    }
    this.commandQueue.length = 0;
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    this.lastHeartbeatAt = 0;
    this.emit('connection', false);
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    const port = this.port;
    const expectedHost = port === undefined ? '' : `127.0.0.1:${port}`;
    if (request.headers.host !== expectedHost || !isLoopback(request.socket.remoteAddress)) {
      writeJson(response, 403, { error: 'forbidden' });
      return;
    }
    const parsedUrl = new URL(request.url ?? '/', this.origin);
    const path = parsedUrl.pathname;
    if (parsedUrl.search || parsedUrl.hash) {
      writeJson(response, 404, { error: 'not found' });
      return;
    }
    if (path === '/' && request.method === 'GET') {
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== this.origin) {
        writeJson(response, 403, { error: 'forbidden' });
        return;
      }
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline' https://www.youtube.com https://s.ytimg.com; style-src 'unsafe-inline'; frame-src https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'self'; img-src https: data:; frame-ancestors 'none'",
        'referrer-policy': 'strict-origin-when-cross-origin',
      });
      response.end(renderCompanionPage(this.token, port!));
      return;
    }
    if (request.headers.origin !== this.origin) {
      writeJson(response, 403, { error: 'forbidden' });
      return;
    }
    const client = request.socket.remoteAddress ?? 'unknown';
    if (!this.allowRequest(client)) {
      writeJson(response, 429, { error: 'rate limited' });
      return;
    }
    if (!this.authorized(request.headers.authorization)) {
      writeJson(response, 401, { error: 'unauthorized' });
      return;
    }
    if (path === '/bridge/commands' && request.method === 'POST') {
      if (request.headers['content-type'] !== 'application/json') {
        writeJson(response, 415, { error: 'content type must be application/json' });
        return;
      }
      let body: unknown;
      try {
        body = await readJson(request);
      } catch {
        writeJson(response, 400, { error: 'invalid body' });
        return;
      }
      if (!isRecord(body) || Object.keys(body).length !== 0) {
        writeJson(response, 400, { error: 'invalid poll request' });
        return;
      }
      const command = await this.nextCommand();
      writeJson(response, 200, { command: command ?? null });
      return;
    }
    if (path === '/bridge/events' && request.method === 'POST') {
      if (request.headers['content-type'] !== 'application/json') {
        writeJson(response, 415, { error: 'content type must be application/json' });
        return;
      }
      let body: unknown;
      try {
        body = await readJson(request);
      } catch {
        writeJson(response, 400, { error: 'invalid body' });
        return;
      }
      const event = parseCompanionEvent(body);
      if (!event) {
        writeJson(response, 400, { error: 'invalid event' });
        return;
      }
      this.acceptEvent(event);
      writeJson(response, 202, { accepted: true });
      return;
    }
    writeJson(response, 404, { error: 'not found' });
  }

  private allowRequest(client: string): boolean {
    const now = Date.now();
    let bucket = this.requestCounts.get(client);
    if (!bucket || now - bucket.start >= 60_000) {
      bucket = { start: now, count: 0 };
      this.requestCounts.set(client, bucket);
    }
    bucket.count += 1;
    return bucket.count <= this.maxRequestsPerMinute;
  }

  private authorized(authorization: string | undefined): boolean {
    if (!authorization?.startsWith('Bearer ')) return false;
    const supplied = Buffer.from(authorization.slice(7));
    const expected = Buffer.from(this.token);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  private async nextCommand(): Promise<CompanionCommand | undefined> {
    const command = this.commandQueue.shift();
    if (command) return command;
    if (this.closing) return undefined;
    return new Promise((resolve) => {
      const waiter: PollWaiter = {
        resolve,
        timer: setTimeout(() => {
          const index = this.pollWaiters.indexOf(waiter);
          if (index >= 0) this.pollWaiters.splice(index, 1);
          resolve(undefined);
        }, 20_000),
      };
      this.pollWaiters.push(waiter);
    });
  }

  private acceptEvent(event: CompanionEvent): void {
    if (event.type === 'heartbeat') {
      const wasConnected = this.isConnected;
      this.lastHeartbeatAt = Date.now();
      if (!wasConnected) this.emit('connection', true);
      this.emit('heartbeat', event);
      return;
    }
    if (event.type === 'state') {
      this.emit('state', event.state);
      return;
    }
    const pending = this.pending.get(event.ack.requestId);
    if (!pending || pending.generationId !== event.ack.generationId || !validAckForCommand(pending.commandType, event.ack)) return;
    clearTimeout(pending.timer);
    this.pending.delete(event.ack.requestId);
    this.completed.add(event.ack.requestId);
    if (this.completed.size > 512) this.completed.delete(this.completed.values().next().value as string);
    pending.resolve(event.ack);
    this.emit('ack', event.ack);
  }
}

function parseCompanionEvent(value: unknown): CompanionEvent | undefined {
  const record = asRecord(value);
  if (!record || typeof record.type !== 'string') return undefined;
  if (record.type === 'heartbeat' && exactKeys(record, ['type', 'generationId', 'state'])
    && isGenerationOrZero(record.generationId) && typeof record.state === 'string' && record.state.length <= 32) {
    return { type: 'heartbeat', generationId: record.generationId, state: record.state };
  }
  if (record.type === 'state' && exactKeys(record, ['type', 'generationId', 'videoId', 'state', 'currentTimeMs', 'durationMs'], ['error'])
    && isGeneration(record.generationId) && typeof record.videoId === 'string' && record.videoId.length <= 32
    && isVideoState(record.state) && isFiniteNonnegative(record.currentTimeMs)
    && (record.durationMs === null || isFiniteNonnegative(record.durationMs))
    && (record.error === undefined || (typeof record.error === 'string' && record.error.length <= 500))) {
    return {
      type: 'state',
      state: {
        generationId: record.generationId,
        videoId: record.videoId,
        state: record.state,
        currentTimeMs: record.currentTimeMs,
        durationMs: record.durationMs,
        ...(typeof record.error === 'string' ? { error: record.error } : {}),
      },
    };
  }
  if (record.type === 'ack' && exactKeys(record, ['type', 'requestId', 'generationId', 'ok', 'code'], ['payload'])
    && typeof record.requestId === 'string' && isUuid(record.requestId) && isGeneration(record.generationId)
    && typeof record.ok === 'boolean' && typeof record.code === 'string' && record.code.length <= 64
    && (record.payload === undefined || validAckPayload(record.code, record.payload))) {
    return {
      type: 'ack',
      ack: {
        requestId: record.requestId,
        generationId: record.generationId,
        ok: record.ok,
        code: record.code,
        ...(isRecord(record.payload) ? { payload: record.payload } : {}),
      },
    };
  }
  return undefined;
}

function validateCommand(command: CompanionCommand): void {
  if (!isUuid(command.requestId) || !isGeneration(command.generationId)
    || !Number.isSafeInteger(command.expiresAt) || command.expiresAt <= Date.now()) {
    throw new Error('Invalid companion command envelope.');
  }
  const keys = Object.keys(command.payload);
  const valid = command.type === 'play'
    ? keys.includes('videoId') && keys.every((key) => key === 'videoId' || key === 'volume')
      && typeof command.payload.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(command.payload.videoId)
      && (command.payload.volume === undefined || (Number.isInteger(command.payload.volume) && Number(command.payload.volume) >= 0 && Number(command.payload.volume) <= 100))
    : command.type === 'seek'
      ? keys.length === 1 && keys[0] === 'timeSeconds' && typeof command.payload.timeSeconds === 'number' && Number.isFinite(command.payload.timeSeconds) && command.payload.timeSeconds >= 0
      : command.type === 'set-volume'
        ? keys.length === 1 && keys[0] === 'volume' && typeof command.payload.volume === 'number' && Number.isInteger(command.payload.volume) && command.payload.volume >= 0 && command.payload.volume <= 100
        : keys.length === 0;
  if (!valid) throw new Error(`Invalid ${command.type} command payload.`);
}

function validAckForCommand(type: CompanionCommandType, ack: CompanionAck): boolean {
  if (!ack.ok) return ack.code === 'autoplay-blocked' && (type === 'play' || type === 'resume')
    || ack.code === 'player-error';
  const expected: Record<CompanionCommandType, string> = {
    play: 'playing', pause: 'paused', resume: 'playing', stop: 'stopped',
    seek: 'seeked', 'set-volume': 'volume-set', 'get-state': 'state',
  };
  return ack.code === expected[type];
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  let body = '';
  for await (const chunk of request) {
    body += chunk.toString();
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('Request body too large.');
  }
  return JSON.parse(body) as unknown;
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key))
    && keys.every((key) => required.includes(key) || optional.includes(key));
}

function isGeneration(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function isGenerationOrZero(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isFiniteNonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validAckPayload(code: string, value: unknown): value is Record<string, unknown> {
  const record = asRecord(value);
  if (!record) return false;
  if (code === 'player-error') {
    return exactKeys(record, ['message'], ['playerCode']) && typeof record.message === 'string'
      && record.message.length <= 500 && (record.playerCode === undefined || (Number.isInteger(record.playerCode) && Number(record.playerCode) >= 0));
  }
  if (code === 'volume-set') {
    return exactKeys(record, ['volume']) && Number.isInteger(record.volume)
      && Number(record.volume) >= 0 && Number(record.volume) <= 100;
  }
  if (code === 'state') {
    return exactKeys(record, ['state', 'currentTimeMs', 'durationMs']) && isVideoState(record.state)
      && isFiniteNonnegative(record.currentTimeMs)
      && (record.durationMs === null || isFiniteNonnegative(record.durationMs));
  }
  return false;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isVideoState(value: unknown): value is CompanionStateEvent['state'] {
  return value === 'unstarted' || value === 'playing' || value === 'paused'
    || value === 'buffering' || value === 'ended' || value === 'cued' || value === 'error';
}
