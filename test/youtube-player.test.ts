import { describe, expect, it, vi } from 'vitest';
import type { Track } from '../src/core/types.js';
import { YouTubePlayer } from '../src/audio/youtube-player.js';
import type { CompanionCommand } from '../src/youtube/companion-server.js';

const track: Track = {
  id: 'youtube:abcdefghijk', providerId: 'youtube', videoId: 'abcdefghijk', title: 'Demo video', durationMs: 25_000,
};

async function connectPlayer(options: { commandTimeoutMs?: number; heartbeatGraceMs?: number } = {}) {
  let pageUrl = '';
  const player = new YouTubePlayer({
    openBrowser: (url) => { pageUrl = url; },
    connectionTimeoutMs: 1000,
    companionOptions: options,
  });
  const result = { player, get pageUrl() { return pageUrl; } };
  return result;
}

async function attachMockBrowser(pageUrl: string) {
  const origin = pageUrl;
  const page = await fetch(origin);
  const html = await page.text();
  const token = /const TERMUSIC_TOKEN="([^"]+)"/.exec(html)?.[1];
  if (!token) throw new Error('No session token was served to the local companion.');
  const headers = { origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const heartbeat = () => fetch(`${origin}/bridge/events`, {
    method: 'POST', headers, body: JSON.stringify({ type: 'heartbeat', generationId: 0, state: 'ready' }),
  });
  const nextCommand = async (): Promise<CompanionCommand> => {
    const response = await fetch(`${origin}/bridge/commands`, { method: 'POST', headers, body: '{}' });
    const body = await response.json() as { command: CompanionCommand | null };
    if (!body.command) throw new Error('No command was queued for the companion.');
    return body.command;
  };
  const postEvent = (event: unknown) => fetch(`${origin}/bridge/events`, {
    method: 'POST', headers, body: JSON.stringify(event),
  });
  const acknowledge = (command: CompanionCommand, ok: boolean, code: string, payload?: Record<string, unknown>) => postEvent({
    type: 'ack', requestId: command.requestId, generationId: command.generationId, ok, code, ...(payload ? { payload } : {}),
  });
  return { origin, token, headers, heartbeat, nextCommand, postEvent, acknowledge };
}

async function closeWithBrowserAck(player: YouTubePlayer, browser: Awaited<ReturnType<typeof attachMockBrowser>>): Promise<void> {
  const closing = player.close();
  if (player.getState().status !== 'idle') {
    const stop = await browser.nextCommand();
    expect(stop.type).toBe('stop');
    await browser.acknowledge(stop, true, 'stopped');
  }
  await closing;
}

describe('YouTubePlayer', () => {
  it('waits for a correlated PLAYING acknowledgement before resolving play', async () => {
    const instance = await connectPlayer();
    let settled = false;
    const play = instance.player.play(track, undefined, 41).then((id) => { settled = true; return id; });
    await vi.waitFor(() => expect(instance.pageUrl).not.toBe(''));
    const browser = await attachMockBrowser(instance.pageUrl);
    await browser.heartbeat();
    const command = await browser.nextCommand();
    expect(command).toMatchObject({ type: 'play', generationId: 41, payload: { videoId: 'abcdefghijk' } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    await browser.postEvent({
      type: 'state', generationId: 41, videoId: 'abcdefghijk', state: 'playing', currentTimeMs: 0, durationMs: 25_000,
    });
    await browser.acknowledge(command, true, 'playing');
    await expect(play).resolves.toBe(41);
    expect(instance.player.getState()).toMatchObject({ status: 'playing', track, durationMs: 25_000 });
    await browser.postEvent({ type: 'state', generationId: 40, videoId: 'abcdefghijk', state: 'paused', currentTimeMs: 10_000, durationMs: 25_000 });
    expect(instance.player.getState().status).toBe('playing');
    await closeWithBrowserAck(instance.player, browser);
  });

  it('returns an explicit autoplay-blocked state and allows native user interaction to start playback', async () => {
    const instance = await connectPlayer();
    const play = instance.player.play(track, undefined, 7);
    await vi.waitFor(() => expect(instance.pageUrl).not.toBe(''));
    const browser = await attachMockBrowser(instance.pageUrl);
    await browser.heartbeat();
    const command = await browser.nextCommand();
    await browser.acknowledge(command, false, 'autoplay-blocked');
    await expect(play).resolves.toBe(7);
    expect(instance.player.getState().status).toBe('awaiting-interaction');

    await browser.postEvent({ type: 'state', generationId: 7, videoId: 'abcdefghijk', state: 'playing', currentTimeMs: 1200, durationMs: 25_000 });
    await vi.waitFor(() => expect(instance.player.getState()).toMatchObject({ status: 'playing', currentTimeMs: 1200 }));
    await closeWithBrowserAck(instance.player, browser);
  });

  it('routes pause, resume, seek, volume and position through explicit acknowledgements', async () => {
    const instance = await connectPlayer();
    const play = instance.player.play(track, undefined, 5);
    await vi.waitFor(() => expect(instance.pageUrl).not.toBe(''));
    const browser = await attachMockBrowser(instance.pageUrl);
    await browser.heartbeat();
    const playCommand = await browser.nextCommand();
    await browser.postEvent({ type: 'state', generationId: 5, videoId: 'abcdefghijk', state: 'playing', currentTimeMs: 0, durationMs: 25_000 });
    await browser.acknowledge(playCommand, true, 'playing');
    await play;

    const pause = instance.player.pause();
    const pauseCommand = await browser.nextCommand();
    await browser.acknowledge(pauseCommand, true, 'paused');
    await pause;
    expect(instance.player.getState().status).toBe('paused');

    const resume = instance.player.resume();
    const resumeCommand = await browser.nextCommand();
    await browser.acknowledge(resumeCommand, true, 'playing');
    await resume;
    const seek = instance.player.seek(3200);
    const seekCommand = await browser.nextCommand();
    expect(seekCommand).toMatchObject({ type: 'seek', payload: { timeSeconds: 3.2 } });
    await browser.acknowledge(seekCommand, true, 'seeked');
    await seek;
    const volume = instance.player.setVolume(37);
    const volumeCommand = await browser.nextCommand();
    expect(volumeCommand).toMatchObject({ type: 'set-volume', payload: { volume: 37 } });
    await browser.acknowledge(volumeCommand, true, 'volume-set', { volume: 37 });
    await volume;
    const currentTime = instance.player.getPositionMs();
    const stateCommand = await browser.nextCommand();
    await browser.acknowledge(stateCommand, true, 'state', { state: 'playing', currentTimeMs: 8100, durationMs: 25_000 });
    await expect(currentTime).resolves.toBe(8100);
    await closeWithBrowserAck(instance.player, browser);
  });

  it('ignores duplicate completion events and reports browser closure after grace', async () => {
    const instance = await connectPlayer({ heartbeatGraceMs: 120 });
    const events: unknown[] = [];
    instance.player.onEvent((event) => events.push(event));
    const play = instance.player.play(track, undefined, 9);
    await vi.waitFor(() => expect(instance.pageUrl).not.toBe(''));
    const browser = await attachMockBrowser(instance.pageUrl);
    await browser.heartbeat();
    const command = await browser.nextCommand();
    await browser.postEvent({ type: 'state', generationId: 9, videoId: 'abcdefghijk', state: 'playing', currentTimeMs: 0, durationMs: 25_000 });
    await browser.acknowledge(command, true, 'playing');
    await play;
    await vi.waitFor(() => expect(instance.player.getState().status).toBe('disconnected'), { timeout: 1000 });
    expect(events.filter((event) => (event as { type?: string }).type === 'disconnected')).toHaveLength(1);
    const ended = { type: 'state', generationId: 9, videoId: 'abcdefghijk', state: 'ended', currentTimeMs: 25_000, durationMs: 25_000 };
    await browser.postEvent(ended);
    await browser.postEvent(ended);
    await vi.waitFor(() => expect(events.filter((event) => (event as { type?: string }).type === 'track-ended')).toHaveLength(1));
    await instance.player.close();
  });

  it('fails rather than claiming success when the companion does not acknowledge', async () => {
    const instance = await connectPlayer({ commandTimeoutMs: 80, heartbeatGraceMs: 10_000 });
    const play = instance.player.play(track, undefined, 12);
    await vi.waitFor(() => expect(instance.pageUrl).not.toBe(''));
    const browser = await attachMockBrowser(instance.pageUrl);
    await browser.heartbeat();
    await browser.nextCommand(); // Receive, but deliberately do not acknowledge the command.
    await expect(play).rejects.toThrow('Timed out waiting for YouTube player acknowledgement');
    await instance.player.close();
  });

  it('reports unavailable or embedding-restricted videos as player errors', async () => {
    const instance = await connectPlayer();
    const play = instance.player.play(track, undefined, 15);
    await vi.waitFor(() => expect(instance.pageUrl).not.toBe(''));
    const browser = await attachMockBrowser(instance.pageUrl);
    await browser.heartbeat();
    const command = await browser.nextCommand();
    const message = 'The owner does not allow this video to play in embedded players.';
    const rejectedPlay = expect(play).rejects.toThrow(message);
    await browser.postEvent({
      type: 'state', generationId: 15, videoId: 'abcdefghijk', state: 'error',
      currentTimeMs: 0, durationMs: null, error: message,
    });
    await browser.acknowledge(command, false, 'player-error', { message, playerCode: 101 });
    await rejectedPlay;
    expect(instance.player.getState().status).toBe('idle');
    await instance.player.close();
  });
});
