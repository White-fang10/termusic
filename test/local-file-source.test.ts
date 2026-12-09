import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalTrack, resolveLocalFile } from '../src/providers/local-file-source.js';

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('local file source', () => {
  it('creates an absolute local track and resolves a readable file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'termusic-local-test-'));
    temporaryPaths.push(directory);
    const path = join(directory, 'song.wav');
    await writeFile(path, Buffer.from('audio'));

    const track = createLocalTrack(path);

    expect(track).toMatchObject({ id: path, providerId: 'local-files', title: 'song.wav' });
    expect(await resolveLocalFile(track)).toEqual({ kind: 'file', path });
  });

  it('rejects missing paths and directories with actionable errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'termusic-local-test-'));
    temporaryPaths.push(directory);
    const folder = join(directory, 'folder');
    await mkdir(folder);

    await expect(resolveLocalFile(createLocalTrack(join(directory, 'missing.wav')))).rejects.toThrow('Cannot read audio file');
    await expect(resolveLocalFile(createLocalTrack(folder))).rejects.toThrow('Path is not a file.');
  });
});
