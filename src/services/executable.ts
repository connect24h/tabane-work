import { accessSync, constants, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';

export class ExecutableNotFoundError extends Error {
  constructor(name: string) {
    super(`Executable not found: ${name}`);
  }
}

export function resolveExecutable(name: string): string {
  const candidates = isAbsolute(name) ? [name] : name && basename(name) === name
    ? (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map((dir) => join(dir, name))
    : [];
  for (const path of candidates) {
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      continue;
    }
  }
  throw new ExecutableNotFoundError(name);
}
