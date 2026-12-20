import { devNull } from 'node:os';

export const MAX_GIT_OUTPUT_MIB = 32;
export const MAX_GIT_OUTPUT_BYTES = MAX_GIT_OUTPUT_MIB * 1024 * 1024;
export const SAFE_GIT_ARGS = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`] as const;
