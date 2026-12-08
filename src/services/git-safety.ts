import { devNull } from 'node:os';

export const SAFE_GIT_ARGS = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`] as const;
