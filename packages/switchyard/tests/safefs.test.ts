import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import tmp from 'tmp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertDirNotRedirected, assertNotLink, isLink, writeFileAtomic } from '../src/lib/safefs.js';

// Plain directories only: this module never touches git.

let dir: tmp.DirResult;
let elsewhere: tmp.DirResult;

beforeEach(() => {
  dir = tmp.dirSync({ unsafeCleanup: true, prefix: 'fleet-safefs-' });
  elsewhere = tmp.dirSync({ unsafeCleanup: true, prefix: 'fleet-safefs-out-' });
});

afterEach(() => {
  dir.removeCallback();
  elsewhere.removeCallback();
});

/** A directory link that needs no privilege: a junction on Windows, a symlink elsewhere. */
function linkDir(target: string, link: string): void {
  symlinkSync(target, link, 'junction');
}

describe('writeFileAtomic', () => {
  it('writes the content and leaves no temp file behind', () => {
    const file = path.join(dir.name, 'state.json');

    writeFileAtomic(file, 'one\n');
    writeFileAtomic(file, 'two\n');

    expect(readFileSync(file, 'utf8')).toBe('two\n');
    expect(readdirSync(dir.name)).toEqual(['state.json']);
  });

  it('replaces a hard link at the name and leaves the other file alone', () => {
    const victim = path.join(elsewhere.name, 'victim.txt');
    writeFileSync(victim, 'keep me\n');
    const file = path.join(dir.name, 'token');
    linkSync(victim, file);

    writeFileAtomic(file, 'secret\n');

    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
    expect(readFileSync(file, 'utf8')).toBe('secret\n');
  });

  it('refuses to replace a directory', () => {
    const file = path.join(dir.name, 'token');
    mkdirSync(file);

    expect(() => writeFileAtomic(file, 'secret\n')).toThrow(/Refusing to replace/);
    expect(readdirSync(dir.name)).toEqual(['token']);
  });

  it('never writes through a link to a directory at the file name', () => {
    const file = path.join(dir.name, 'token');
    linkDir(elsewhere.name, file);

    // A Windows junction cannot be replaced by a rename, so the write is
    // refused. A POSIX symlink is replaced by the new file. Either way
    // nothing lands in the directory the link pointed at.
    if (process.platform === 'win32') {
      expect(() => writeFileAtomic(file, 'secret\n')).toThrow(/Refusing to replace/);
    } else {
      writeFileAtomic(file, 'secret\n');
      expect(readFileSync(file, 'utf8')).toBe('secret\n');
      expect(isLink(file)).toBe(false);
    }
    expect(readdirSync(elsewhere.name)).toEqual([]);
  });

  it('refuses when a directory on the way is a link out of the root', () => {
    linkDir(elsewhere.name, path.join(dir.name, '.fleet'));
    const file = path.join(dir.name, '.fleet', 'state.json');

    expect(() => writeFileAtomic(file, '{}\n', { root: dir.name })).toThrow(/Refusing to write/);
    expect(existsSync(path.join(elsewhere.name, 'state.json'))).toBe(false);
  });

  it('accepts a root that is itself reached through a link', () => {
    const real = path.join(elsewhere.name, 'repo');
    mkdirSync(real);
    const viaLink = path.join(dir.name, 'repo-link');
    linkDir(real, viaLink);

    writeFileAtomic(path.join(viaLink, '.fleet', 'state.json'), '{}\n', { root: viaLink });

    expect(readFileSync(path.join(real, '.fleet', 'state.json'), 'utf8')).toBe('{}\n');
  });
});

describe('link checks', () => {
  it('isLink sees a directory link and not a plain directory or a missing path', () => {
    const link = path.join(dir.name, 'link');
    linkDir(elsewhere.name, link);

    expect(isLink(link)).toBe(true);
    expect(isLink(elsewhere.name)).toBe(false);
    expect(isLink(path.join(dir.name, 'missing'))).toBe(false);
  });

  it('assertDirNotRedirected passes a plain nested directory', () => {
    const nested = path.join(dir.name, 'a', 'b');
    mkdirSync(nested, { recursive: true });

    expect(() => assertDirNotRedirected(nested, dir.name)).not.toThrow();
  });

  it('assertNotLink refuses a hard-linked file and passes a plain or missing one', () => {
    const plain = path.join(dir.name, 'plain');
    writeFileSync(plain, 'x');
    const linked = path.join(dir.name, 'linked');
    linkSync(path.join(dir.name, 'plain'), linked);

    expect(() => assertNotLink(linked, 'a test file')).toThrow(/Refusing to write/);
    expect(() => assertNotLink(path.join(dir.name, 'missing'), 'a test file')).not.toThrow();
    // `plain` now has two names as well: both ends of a hard link look alike.
    expect(() => assertNotLink(plain, 'a test file')).toThrow(/Refusing to write/);
  });
});
