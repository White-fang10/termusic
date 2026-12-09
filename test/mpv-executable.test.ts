import { describe, expect, it } from 'vitest';
import { resolveMpvExecutable } from '../src/audio/mpv-executable.js';

describe('resolveMpvExecutable', () => {
  it('prefers the Windows console launcher', () => {
    expect(resolveMpvExecutable('win32', '')).toBe('mpv.com');
  });

  it('uses the platform PATH executable on Linux and macOS', () => {
    expect(resolveMpvExecutable('linux', '')).toBe('mpv');
    expect(resolveMpvExecutable('darwin', '')).toBe('mpv');
  });

  it('uses an explicitly configured executable path', () => {
    expect(resolveMpvExecutable('win32', 'D:\\Tools\\mpv\\mpv.com')).toBe('D:\\Tools\\mpv\\mpv.com');
  });
});
