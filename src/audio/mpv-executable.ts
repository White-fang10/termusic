import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

export function resolveMpvExecutable(
  platform: NodeJS.Platform = process.platform,
  configuredPath = process.env.TERMUSIC_MPV_PATH,
): string {
  if (configuredPath) return configuredPath;
  return platform === 'win32' ? 'mpv.com' : 'mpv';
}

export function resolveIpcAddress(
  platform: NodeJS.Platform = process.platform,
  id = `${process.pid}-${randomUUID()}`,
): string {
  if (platform === 'win32') return `\\\\.\\pipe\\termusic-${id}`;
  return join(tmpdir(), `termusic-${id}.sock`);
}
