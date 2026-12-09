import type { PlaybackCommands } from '../application/playback-service.js';
import type { SearchResult } from '../core/types.js';
import type { MusicProvider } from '../providers/music-provider.js';
import type { ProviderRegistry } from '../providers/provider-registry.js';

export interface SearchCommandServices {
  readonly provider: MusicProvider;
  readonly registry?: ProviderRegistry;
  readonly select: (results: readonly SearchResult[]) => Promise<SearchResult | undefined>;
}

export type CommandResult = 'continue' | 'exit';

export async function handleCommand(
  input: string,
  playback: PlaybackCommands,
  write: (message: string) => void,
  search?: SearchCommandServices,
): Promise<CommandResult> {
  const trimmed = input.trim();
  if (trimmed.length === 0) return 'continue';
  const separator = trimmed.search(/\s/);
  const command = separator < 0 ? trimmed : trimmed.slice(0, separator);
  const argument = separator < 0 ? '' : trimmed.slice(separator).trim();

  try {
    switch (command) {
      case '/help':
        write('Commands: /providers, /provider <id>, /search <query>, /add <file-path>, /queue, /remove <number>, /clear, /next, /prev, /play [path|number], /seek <seconds>, /shuffle, /repeat, /current, /pause, /stop, /volume <0-100>, /help, /exit');
        return 'continue';
      case '/providers': {
        if (!search?.registry) throw new Error('Provider listing is unavailable.');
        write(search.registry.list().map((provider) => {
          const caps = provider.capabilities;
          const supported = [caps.search && 'search', caps.metadata && 'metadata', caps.playback && 'playback', caps.pause && 'pause/resume', caps.playbackStatus && 'status'].filter(Boolean).join(', ') || 'no active capabilities';
          return `${provider.id} (${provider.name}) - ${provider.connected ? 'configured' : 'not configured'}; ${supported}; queue-compatible: ${caps.queueCompatibility ? 'yes' : 'no'}`;
        }).join('\n'));
        return 'continue';
      }
      case '/provider': {
        const id = requireArgument(argument, 'Usage: /provider <id>');
        if (!search?.registry) throw new Error('Provider selection is unavailable.');
        search.registry.select(id);
        write(`Search provider set to ${search.registry.getSelected()?.descriptor.name ?? id}.`);
        return 'continue';
      }
      case '/search': {
        const query = requireArgument(argument, 'Usage: /search <query>');
        if (!search) throw new Error('Search is unavailable.');
        const provider = search.registry?.getSelected()?.provider ?? search.provider;
        const providerName = search.registry?.getSelected()?.descriptor.name ?? provider.name;
        const results = search.registry ? await search.registry.search(query) : await provider.search(query);
        if (results.length === 0) {
          write(provider.id === 'youtube' ? 'No YouTube videos found.' : `No ${providerName} results found.`);
          return 'continue';
        }
        const selected = await search.select(results);
        if (!selected) {
          write('Search cancelled.');
          return 'continue';
        }
        await playback.queueTrackReference(selected.track);
        write(provider.id === 'youtube'
          ? `Queued YouTube reference: ${selected.track.title}. YouTube playback will be added separately.`
          : `Queued ${providerName} reference: ${selected.track.title}.`);
        return 'continue';
      }
      case '/add': {
        const path = requireArgument(argument, 'Usage: /add <file-path>');
        const item = await playback.addPath(unquotePath(path));
        write(`Added: ${item.track.title}`);
        return 'continue';
      }
      case '/queue': {
        const queue = playback.getQueueSnapshot();
        if (queue.items.length === 0) {
          write('Queue is empty.');
          return 'continue';
        }
        const rows = queue.items.map((item, index) => {
          const marker = queue.currentItem?.id === item.id ? '> ' : '  ';
          const artist = item.track.artist ? ` - ${item.track.artist}` : '';
          return `${marker}${index + 1}. ${item.track.title}${artist}`;
        });
        write(`Queue (${queue.items.length})${queue.shuffled ? ' [shuffled]' : ''} [repeat: ${queue.repeatMode}]\n${rows.join('\n')}`);
        return 'continue';
      }
      case '/remove': {
        const position = parsePosition(argument, 'Usage: /remove <number>');
        const removed = await playback.remove(position);
        write(`Removed ${position}. ${removed.track.title}`);
        return 'continue';
      }
      case '/clear':
        await playback.clearQueue();
        write(playback.getPlaybackState().status === 'idle'
          ? 'Queue cleared and playback stopped.'
          : 'Queue cleared. Playback remains active because the backend could not stop it.');
        return 'continue';
      case '/next':
        write(await playback.next() ? playbackConfirmationMessage(playback, 'Playing next track.') : 'No next track in the queue.');
        return 'continue';
      case '/prev': {
        const result = await playback.previous();
        write(result === 'restarted' ? playbackConfirmationMessage(playback, 'Restarted current track.') : result === 'played' ? playbackConfirmationMessage(playback, 'Playing previous track.') : 'No previous track in the queue.');
        return 'continue';
      }
      case '/play':
        if (argument.length === 0) {
          await playback.resume();
          write(playbackConfirmationMessage(playback, 'Playback resumed.'));
        } else if (!isQuoted(argument) && /^\d+$/.test(argument)) {
          const item = await playback.playPosition(Number(argument));
          write(playbackConfirmationMessage(playback, `Playing: ${item.track.title}`));
        } else {
          const item = await playback.playPath(unquotePath(argument));
          write(`Playing: ${item.track.title}`);
        }
        return 'continue';
      case '/seek': {
        const value = requireArgument(argument, 'Usage: /seek <seconds>');
        if (!/^(?:\d+)(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) throw new Error('Usage: /seek <seconds>');
        await playback.seek(Number(value) * 1000);
        write(`Seeked to ${value} seconds.`);
        return 'continue';
      }
      case '/shuffle':
        write(await playback.toggleShuffle() ? 'Shuffle enabled.' : 'Shuffle disabled.');
        return 'continue';
      case '/repeat':
        write(`Repeat: ${await playback.cycleRepeatMode()}.`);
        return 'continue';
      case '/pause':
        await playback.pause();
        write('Playback paused.');
        return 'continue';
      case '/stop':
        await playback.stop();
        write('Playback stopped.');
        return 'continue';
      case '/volume': {
        const value = requireArgument(argument, 'Usage: /volume <0-100>');
        if (!/^(?:100|[0-9]{1,2})$/.test(value)) throw new Error('Usage: /volume <0-100>');
        await playback.setVolume(Number(value));
        const state = playback.getPlaybackState();
        const track = state.status === 'idle' ? playback.getQueueSnapshot().currentItem?.track : state.track;
        const provider = track?.providerId === 'youtube' ? 'YouTube player' : 'MPV player';
        write(`${provider} volume set to ${value}% (operating-system volume is unchanged).`);
        return 'continue';
      }
      case '/current':
        write(await playback.getCurrentSummary());
        return 'continue';
      case '/exit':
        write('Goodbye.');
        return 'exit';
      default:
        write(`Unknown command: ${trimmed}. Use /help to see available commands.`);
        return 'continue';
    }
  } catch (error) {
    write(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 'continue';
  }
}

function playbackConfirmationMessage(playback: PlaybackCommands, success: string): string {
  const state = playback.getPlaybackState();
  if (state.status === 'awaiting-interaction') {
    return 'Autoplay was blocked. Click Play in the visible YouTube player; playback will be confirmed after the player starts.';
  }
  if (state.status === 'buffering' && state.track.providerId === 'youtube') {
    return 'The YouTube player is buffering; playback is not confirmed yet.';
  }
  return success;
}

function requireArgument(argument: string, usage: string): string {
  if (argument.length === 0) throw new Error(usage);
  return argument;
}

function parsePosition(argument: string, usage: string): number {
  const value = requireArgument(argument, usage);
  if (!/^\d+$/.test(value)) throw new Error(usage);
  return Number(value);
}

function isQuoted(value: string): boolean {
  return (value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"));
}

function unquotePath(value: string): string {
  return isQuoted(value) ? value.slice(1, -1) : value;
}
