import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { PlayableSource, Track } from '../core/types.js';

export const LOCAL_FILES_PROVIDER_ID = 'local-files';

export function createLocalTrack(path: string): Track {
  const absolutePath = resolve(path);
  return {
    id: absolutePath,
    providerId: LOCAL_FILES_PROVIDER_ID,
    canonicalReference: absolutePath,
    title: basename(absolutePath) || absolutePath,
  };
}

export async function resolveLocalFile(track: Track): Promise<PlayableSource> {
  if (track.providerId !== LOCAL_FILES_PROVIDER_ID) {
    throw new Error(`No local file resolver for provider "${track.providerId}".`);
  }

  const path = track.id;
  try {
    await access(path, constants.R_OK);
    const details = await stat(path);
    if (!details.isFile()) throw new Error('Path is not a file.');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read audio file "${path}": ${reason}`, { cause: error });
  }
  return { kind: 'file', path };
}
