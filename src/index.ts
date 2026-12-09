export type {
  PlayableSource,
  PlaybackState,
  QueueItem,
  RepeatMode,
  SearchResult,
  Track,
  TrackThumbnail,
} from './core/types.js';
export type { AudioPlayer } from './audio/audio-player.js';
export type { MusicProvider, PlayableMusicProvider } from './providers/music-provider.js';
export { ProviderRegistry } from './providers/provider-registry.js';
export type { RegisteredProvider } from './providers/provider-registry.js';
export type { ProviderCapability, ProviderCapabilities, ProviderDescriptor } from './providers/provider-capabilities.js';
export { SoundCloudProvider } from './providers/soundcloud-provider.js';
export type { SoundCloudProviderOptions } from './providers/soundcloud-provider.js';
export { SpotifyProvider } from './providers/spotify-provider.js';
export type { SpotifyProviderOptions } from './providers/spotify-provider.js';
export { YouTubeProvider, YouTubeApiError } from './providers/youtube-provider.js';
export type { YouTubeProviderOptions, YouTubeApiErrorKind } from './providers/youtube-provider.js';
export { selectSearchResult } from './tui/search-selector.js';
export type { SelectorInput } from './tui/search-selector.js';
export { QueueEngine } from './core/queue-engine.js';
export type { QueueEngineOptions, QueueSnapshot } from './core/queue-engine.js';
export { PlaybackService } from './application/playback-service.js';
export type { PlaybackCommands, PlaybackServiceOptions, SourceResolver } from './application/playback-service.js';
export { MpvPlayer } from './audio/mpv-player.js';
export { YouTubePlayer } from './audio/youtube-player.js';
export type { YouTubePlayerOptions } from './audio/youtube-player.js';
export { PlaybackRouter } from './audio/playback-router.js';
export type { PlaybackBackendRegistration, PlaybackBackendStates } from './audio/playback-router.js';
export { YouTubeCompanionServer } from './youtube/companion-server.js';
export type { CompanionServerOptions, CompanionCommand, CompanionAck, CompanionStateEvent } from './youtube/companion-server.js';
export { resolveIpcAddress, resolveMpvExecutable } from './audio/mpv-executable.js';
export { createLocalTrack, LOCAL_FILES_PROVIDER_ID, resolveLocalFile } from './providers/local-file-source.js';
export type { AudioPlayerEvent } from './audio/audio-player.js';
export type { PlaybackBackendCapabilities, PlaybackDetails } from './audio/audio-player.js';
