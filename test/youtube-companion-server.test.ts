import { afterEach, describe, expect, it, vi } from 'vitest';
import { request as httpRequest } from 'node:http';
import { Script } from 'node:vm';
import { YouTubeCompanionServer } from '../src/youtube/companion-server.js';

const servers: YouTubeCompanionServer[] = [];

async function setup(options: ConstructorParameters<typeof YouTubeCompanionServer>[0] = {}) {
  const server = new YouTubeCompanionServer(options);
  servers.push(server);
  const origin = await server.start();
  const page = await fetch(origin);
  const html = await page.text();
  const token = /const TERMUSIC_TOKEN="([^"]+)"/.exec(html)?.[1];
  if (!token) throw new Error('Companion bootstrap token was not found.');
  const headers = {
    origin,
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  return { server, origin, token, headers, html };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('YouTube companion bridge', () => {
  it('serves a visible player page without putting the token in its URL', async () => {
    const { origin, html } = await setup();
    expect(new URL(origin).pathname).toBe('/');
    expect(new URL(origin).search).toBe('');
    expect(html).toContain('https://www.youtube.com/iframe_api');
    expect(html).toMatch(/width:\s*'560'/);
    expect(html).toMatch(/height:\s*'315'/);
    expect(html).toContain('onAutoplayBlocked');
    expect(html).not.toContain('controls:0');
    const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(inlineScripts).toHaveLength(2);
    expect(() => new Script(inlineScripts[1]?.[1] ?? '')).not.toThrow();
  });

  it('rejects wrong host, wrong origin, missing token and malformed event schemas', async () => {
    const { origin, headers } = await setup();
    const missingToken = await fetch(`${origin}/bridge/commands`, { headers: { origin } });
    expect(missingToken.status).toBe(401);

    const wrongOrigin = await fetch(`${origin}/bridge/events`, {
      method: 'POST', headers: { ...headers, origin: 'https://evil.example' }, body: '{}',
    });
    expect(wrongOrigin.status).toBe(403);

    const wrongHostStatus = await requestWithHost(origin, headers.authorization, 'evil.example');
    expect(wrongHostStatus).toBe(403);

    const malformed = await fetch(`${origin}/bridge/events`, {
      method: 'POST', headers, body: JSON.stringify({ type: 'heartbeat', generationId: 0, state: 'ready', extra: true }),
    });
    expect(malformed.status).toBe(400);
  });

  it('correlates command acknowledgements and rejects mismatched generations', async () => {
    const { server, origin, headers } = await setup();
    await fetch(`${origin}/bridge/events`, {
      method: 'POST', headers, body: JSON.stringify({ type: 'heartbeat', generationId: 0, state: 'ready' }),
    });

    const pending = server.sendCommand('play', 4, { videoId: 'abcDEF12345' });
    const poll = await fetch(`${origin}/bridge/commands`, { method: 'POST', headers, body: '{}' });
    const { command } = await poll.json() as { command: { requestId: string; generationId: number; type: string } };
    expect(command).toMatchObject({ generationId: 4, type: 'play' });
    const invalidAck = await fetch(`${origin}/bridge/events`, {
      method: 'POST', headers, body: JSON.stringify({ type: 'ack', requestId: command.requestId, generationId: 3, ok: true, code: 'playing' }),
    });
    expect(invalidAck.status).toBe(202);
    await fetch(`${origin}/bridge/events`, {
      method: 'POST', headers, body: JSON.stringify({ type: 'ack', requestId: command.requestId, generationId: 4, ok: true, code: 'stopped' }),
    });
    const validAck = await fetch(`${origin}/bridge/events`, {
      method: 'POST', headers, body: JSON.stringify({ type: 'ack', requestId: command.requestId, generationId: 4, ok: true, code: 'playing' }),
    });
    expect(validAck.status).toBe(202);
    await expect(pending).resolves.toMatchObject({ requestId: command.requestId, generationId: 4, ok: true, code: 'playing' });
  });

  it('rate limits bridge requests and detects disconnection after the configured grace', async () => {
    const { server, origin, headers } = await setup({ maxRequestsPerMinute: 2, heartbeatGraceMs: 90 });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await fetch(`${origin}/bridge/events`, {
        method: 'POST', headers,
        body: JSON.stringify({ type: 'heartbeat', generationId: 0, state: 'ready' }),
      });
      if (attempt < 2) expect(response.status).toBe(202);
      else expect(response.status).toBe(429);
    }
    const heartbeatServer = await setup({ heartbeatGraceMs: 90 });
    await fetch(`${heartbeatServer.origin}/bridge/events`, {
      method: 'POST', headers: heartbeatServer.headers,
      body: JSON.stringify({ type: 'heartbeat', generationId: 0, state: 'ready' }),
    });
    await vi.waitFor(() => expect(heartbeatServer.server.isConnected).toBe(true));
    await vi.waitFor(() => expect(heartbeatServer.server.isConnected).toBe(false), { timeout: 1000 });
  });
});

function requestWithHost(origin: string, authorization: string, host: string): Promise<number> {
  const address = new URL(origin);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1',
      port: Number(address.port),
      path: '/bridge/events',
      method: 'POST',
      headers: { host, origin, authorization, 'content-type': 'application/json' },
    }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode ?? 0));
    });
    request.on('error', reject);
    request.end('{}');
  });
}
