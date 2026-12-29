import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSiteRunConfig } from './site-config.ts';

/** Synthetic value in the site token format; every config value under test carries MARKER. */
const TOKEN = 'T0'.repeat(21) + 'k';
const MARKER = 'leakmarker';
const INVALID_CONFIG = 'Invalid site runner config. Expected baseUrl, siteId, worker and projects, with optional tokenFile and workDir.';
const TOKEN_FILE = 'Site token file must be a readable regular file with mode 0600.';
const MISSING_TOKEN = 'Missing or invalid site token. Set TABANE_WORK_SITE_TOKEN or tokenFile.';
const PROTECTED_PATH = 'Invalid or protected site project repository path.';

describe('site runner config validation', () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-site-config-')));
    configPath = join(dir, 'site.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(overrides: object = {}): void {
    writeFileSync(configPath, JSON.stringify({
      baseUrl: 'https://central.example', siteId: 'fixture-site', worker: 'codex',
      projects: { demo: { repoPath: `${MARKER}-project`, testCommand: ['fixture-test', '--flag'] } },
      ...overrides,
    }));
  }

  function load(env: NodeJS.ProcessEnv = { TABANE_WORK_SITE_TOKEN: TOKEN }, protectedPaths: readonly string[] = []) {
    return loadSiteRunConfig(configPath, env, protectedPaths);
  }

  /** Returns the rejection message after checking that it is a fixed text without token or config content. */
  function rejection(run: () => unknown, expected: string): void {
    let message: string | undefined;
    try {
      run();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(expected);
    for (const secret of [TOKEN, MARKER, dir]) expect(message).not.toContain(secret);
  }

  function writeTokenFile(name: string, content: string = `${TOKEN}\n`): string {
    const path = join(dir, name);
    writeFileSync(path, content, { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  }

  describe('baseUrl', () => {
    it.each([
      ['plain http to a remote host', `http://${MARKER}.example`],
      ['plain http to a private address', 'http://192.0.2.10'],
      ['plain http to a name that only starts with localhost', `http://localhost.${MARKER}.example`],
      ['user name', `https://${MARKER}@central.example`],
      ['user name and password', `https://user:${MARKER}@central.example`],
      ['path', `https://central.example/${MARKER}`],
      ['path on loopback', `http://127.0.0.1/${MARKER}`],
      ['query', `https://central.example/?q=${MARKER}`],
      ['hash', `https://central.example/#${MARKER}`],
      ['other scheme', `ftp://${MARKER}.example`],
      ['not a URL', MARKER],
    ])('rejects a baseUrl with %s', (_name, baseUrl) => {
      writeConfig({ baseUrl });
      rejection(() => load(), INVALID_CONFIG);
    });

    it.each([
      ['https://central.example', 'https://central.example'],
      ['https://central.example/', 'https://central.example'],
      ['https://CENTRAL.example:443/', 'https://central.example'],
      ['https://central.example:8443/', 'https://central.example:8443'],
      ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080'],
      ['http://[::1]:8080/', 'http://[::1]:8080'],
      ['http://localhost:8080/', 'http://localhost:8080'],
      ['http://localhost', 'http://localhost'],
    ])('accepts %s as origin %s', (baseUrl, origin) => {
      writeConfig({ baseUrl });
      expect(load().baseUrl).toBe(origin);
    });
  });

  describe('tokenFile', () => {
    it('reads a mode 0600 regular file relative to the config', () => {
      writeTokenFile('access-token');
      writeConfig({ tokenFile: 'access-token' });
      expect(load({}).token).toBe(TOKEN);
    });

    it('rejects a symbolic link to a valid token file', () => {
      symlinkSync(writeTokenFile('access-token'), join(dir, `${MARKER}-link`));
      writeConfig({ tokenFile: `${MARKER}-link` });
      rejection(() => load({}), TOKEN_FILE);
    });

    it('rejects a directory', () => {
      mkdirSync(join(dir, `${MARKER}-tokens`), { mode: 0o600 });
      writeConfig({ tokenFile: `${MARKER}-tokens` });
      rejection(() => load({}), TOKEN_FILE);
    });

    it('rejects a file over 1024 bytes and accepts exactly 1024 bytes', () => {
      // Whitespace padding trims to a valid token, so only the size limit can reject it.
      writeTokenFile(`${MARKER}-token`, TOKEN + '\n'.repeat(1025 - TOKEN.length));
      writeConfig({ tokenFile: `${MARKER}-token` });
      rejection(() => load({}), TOKEN_FILE);

      writeTokenFile(`${MARKER}-token`, TOKEN + '\n'.repeat(1024 - TOKEN.length));
      expect(load({}).token).toBe(TOKEN);
    });

    it('rejects a missing file without falling back to the environment', () => {
      writeConfig({ tokenFile: `${MARKER}-missing` });
      rejection(() => load(), TOKEN_FILE);
    });

    it('rejects a token file whose content is not a site token', () => {
      writeTokenFile(`${MARKER}-token`, `${TOKEN}${MARKER}\n`);
      writeConfig({ tokenFile: `${MARKER}-token` });
      rejection(() => load(), MISSING_TOKEN);
    });
  });

  describe('token from the environment', () => {
    it('rejects a missing TABANE_WORK_SITE_TOKEN when tokenFile is not set', () => {
      writeConfig();
      rejection(() => load({}), MISSING_TOKEN);
    });

    it.each([
      ['empty', ''],
      ['too short', TOKEN.slice(1)],
      ['too long', `${TOKEN}${MARKER}`],
      ['with other characters', `${TOKEN.slice(1)}!`],
    ])('rejects a token that is %s', (_name, value) => {
      writeConfig();
      rejection(() => load({ TABANE_WORK_SITE_TOKEN: value }), MISSING_TOKEN);
    });
  });

  describe('projects and keys', () => {
    it.each([
      `${MARKER}..x`, `${MARKER}.`, `${MARKER}.lock`, `.${MARKER}`, `${MARKER}/x`, `${MARKER} x`, 'x'.repeat(64),
    ])('rejects the project ID %s', (id) => {
      writeConfig({ projects: { [id]: { repoPath: 'project', testCommand: ['fixture-test'] } } });
      rejection(() => load(), INVALID_CONFIG);
    });

    it('accepts project IDs with single dots, hyphens and underscores', () => {
      const project = { repoPath: 'project', testCommand: ['fixture-test'] };
      writeConfig({ projects: { 'a.b-c_d': project, 'x.locked': project, ['y'.repeat(63)]: project } });
      expect([...load().projects.keys()]).toEqual(['a.b-c_d', 'x.locked', 'y'.repeat(63)]);
    });

    it('rejects an unknown top-level key', () => {
      writeConfig({ [MARKER]: TOKEN });
      rejection(() => load(), INVALID_CONFIG);
    });

    it('rejects an inline token key', () => {
      writeConfig({ token: TOKEN });
      rejection(() => load(), INVALID_CONFIG);
    });

    it('rejects an unknown project key', () => {
      writeConfig({ projects: { demo: { repoPath: 'project', testCommand: ['fixture-test'], [MARKER]: true } } });
      rejection(() => load(), INVALID_CONFIG);
    });

    it('rejects a config without projects', () => {
      writeConfig({ projects: {} });
      rejection(() => load(), INVALID_CONFIG);
    });

    it('rejects a config that is not JSON', () => {
      writeFileSync(configPath, `{ "baseUrl": "${MARKER}", "token": "${TOKEN}"`);
      rejection(() => load(), 'Could not read the site runner JSON config.');
    });
  });

  describe('protected repository paths', () => {
    it('resolves an unprotected repoPath relative to the config', () => {
      writeConfig();
      expect(load({ TABANE_WORK_SITE_TOKEN: TOKEN }, [join(dir, 'other')]).projects.get('demo')?.repoPath)
        .toBe(join(dir, `${MARKER}-project`));
    });

    it('rejects a repoPath equal to a protected path', () => {
      writeConfig();
      rejection(() => load({ TABANE_WORK_SITE_TOKEN: TOKEN }, [join(dir, `${MARKER}-project`)]), PROTECTED_PATH);
    });

    it('rejects a repoPath below a protected path', () => {
      writeConfig();
      rejection(() => load({ TABANE_WORK_SITE_TOKEN: TOKEN }, [dir]), PROTECTED_PATH);
    });

    it('rejects a repoPath that reaches a protected path through a symbolic link', () => {
      mkdirSync(join(dir, 'guarded'));
      symlinkSync(join(dir, 'guarded'), join(dir, `${MARKER}-project`));
      writeConfig();
      rejection(() => load({ TABANE_WORK_SITE_TOKEN: TOKEN }, [join(dir, 'guarded')]), PROTECTED_PATH);
    });

    it('rejects the filesystem root', () => {
      writeConfig({ projects: { demo: { repoPath: '/', testCommand: ['fixture-test'] } } });
      rejection(() => load(), PROTECTED_PATH);
    });
  });
});
