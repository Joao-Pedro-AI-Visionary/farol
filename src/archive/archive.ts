// Document archive behind one interface, two implementations:
//
//   box            – Box through the Sprites connector gateway (src/archive/box.ts);
//   local-standin  – a directory tree on the Sprite disk, used while the Box
//                    connection is not set up and in tests. Same folder layout,
//                    labeled as a stand-in wherever it shows up.
//
// Layout: <root>/<LIVE|SAMPLE>/<morning>/<run-id>/{brief.md, incident-report.md,
// decision-log.jsonl, run.json}.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export interface ArchiveFile {
  readonly name: string;
  readonly contentType: string;
  readonly data: string | Uint8Array;
}

export interface StoredFile {
  readonly name: string;
  readonly bytes: number;
  /** Box file id, or the local path for the stand-in. */
  readonly ref: string;
}

export interface ArchiveResult {
  /** Box folder id of the run folder, or its local directory. */
  readonly folder: string;
  readonly path: string;
  readonly files: readonly StoredFile[];
}

export interface DocumentArchive {
  readonly backend: 'box' | 'local-standin';
  readonly description: string;
  /** Creates (or reuses) the folder path and stores the files in it; an existing file of the same name gets a new version. */
  store(path: readonly string[], files: readonly ArchiveFile[]): Promise<ArchiveResult>;
  readonly requests: number;
  /** One cheap call that proves the backend answers (no-op for the stand-in); throws when it does not. */
  probe(): Promise<void>;
}

export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function assertSegments(path: readonly string[], names: readonly string[]): void {
  for (const s of [...path, ...names]) {
    if (!SEGMENT.test(s) || s.includes('..')) throw new ArchiveError(`invalid archive name ${JSON.stringify(s)}`);
  }
}

export function createLocalArchive(opts: { dir: string }): DocumentArchive {
  const root = resolve(opts.dir);
  return {
    backend: 'local-standin',
    async probe() {},
    description: `local stand-in for Box (files under ${root} on the Sprite disk); the Box connection is not set up`,
    requests: 0,
    async store(path, files) {
      assertSegments(path, files.map((f) => f.name));
      const dir = join(root, ...path);
      if (relative(root, dir).startsWith('..')) throw new ArchiveError('archive path escapes the archive root');
      mkdirSync(dir, { recursive: true });
      const stored = files.map((f): StoredFile => {
        const p = join(dir, f.name);
        writeFileSync(p, f.data);
        return { name: f.name, bytes: Buffer.byteLength(f.data), ref: p };
      });
      return { folder: dir, path: path.join('/'), files: stored };
    },
  };
}
