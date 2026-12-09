import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Load simple KEY=VALUE entries from the project .env without overwriting process env. */
export function loadProjectEnv(directory = process.cwd()): void {
  let contents: string;
  try {
    contents = readFileSync(resolve(directory, '.env'), 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }

  for (const line of contents.split(/\r?\n/)) {
    const entry = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!entry) continue;
    const key = entry[1];
    const rawValue = entry[2] ?? '';
    if (!key || process.env[key] !== undefined) continue;
    process.env[key] = unquote(rawValue.replace(/\s+#.*$/, '').trim());
  }
}

function unquote(value: string): string {
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1);
  }
  return value;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
