#!/usr/bin/env node
import { stdin, stdout } from 'node:process';
import { loadProjectEnv } from './env.js';
import { PlaybackService } from '../application/playback-service.js';
import { QueueEngine } from '../core/queue-engine.js';
import { MpvPlayer } from '../audio/mpv-player.js';
import { PlaybackRouter } from '../audio/playback-router.js';
import { YouTubePlayer } from '../audio/youtube-player.js';
import { runCli } from './repl.js';
import { YouTubeProvider } from '../providers/youtube-provider.js';
import { SoundCloudProvider } from '../providers/soundcloud-provider.js';
import { SpotifyProvider } from '../providers/spotify-provider.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import { selectSearchResult, type SelectorInput } from '../tui/search-selector.js';

loadProjectEnv();
const player = new PlaybackRouter();
player.registerBackend('local-files', new MpvPlayer(), 'mpv');
player.registerBackend('youtube', new YouTubePlayer({
  notify: (message) => stdout.write(`${message}\n`),
}), 'youtube-browser');
const playback = new PlaybackService(player, {
  queue: new QueueEngine(),
  notify: (message) => stdout.write(`${message}\n`),
});
const youtube = new YouTubeProvider();
const soundcloud = new SoundCloudProvider();
const spotify = new SpotifyProvider();
const registry = new ProviderRegistry();
registry.register(youtube, { id: 'youtube', name: 'YouTube', connected: Boolean(process.env.YOUTUBE_API_KEY?.trim()), capabilities: { search: true, metadata: true, playback: true, pause: true, resume: true, next: true, previous: true, volume: true, playbackStatus: true, trackDuration: true, queueCompatibility: true } });
registry.register({ id: 'local-files', name: 'Local files', search: async () => { throw new Error('Use /add <file-path> to discover local files.'); } }, { id: 'local-files', name: 'Local files', connected: true, capabilities: { search: false, metadata: true, playback: true, pause: true, resume: true, next: true, previous: true, volume: true, playbackStatus: true, trackDuration: false, queueCompatibility: true } });
registry.register(soundcloud, { id: 'soundcloud', name: 'SoundCloud', connected: soundcloud.configured, capabilities: { search: true, metadata: true, playback: false, pause: false, resume: false, next: false, previous: false, volume: false, playbackStatus: false, trackDuration: true, queueCompatibility: true } });
registry.register(spotify, { id: 'spotify', name: 'Spotify', connected: spotify.configured, capabilities: { search: true, metadata: true, playback: false, pause: false, resume: false, next: false, previous: false, volume: false, playbackStatus: false, trackDuration: true, queueCompatibility: true } });
await runCli(stdin, stdout, playback, {
  provider: youtube,
  registry,
  select: (results) => selectSearchResult(results, stdin as SelectorInput, stdout),
});
