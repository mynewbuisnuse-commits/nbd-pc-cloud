import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectFiles, headerSafeFilename, mimeFor } from '../src/index.js';

test('mime types cover generated office and media outputs', () => {
  assert.equal(mimeFor('report.pdf'), 'application/pdf');
  assert.equal(mimeFor('notes.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(mimeFor('sheet.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(mimeFor('photo.PNG'), 'image/png');
  assert.equal(mimeFor('mystery.bin'), 'application/octet-stream');
});

test('filenames are made header-safe', () => {
  assert.match(headerSafeFilename('my file (final).pdf'), /^[\x20-\x7e]+$/);
  assert.equal(headerSafeFilename(''), 'nbd-output');
  assert.match(headerSafeFilename('تقرير.pdf'), /^[\x20-\x7e]+$/);
});

test('collectFiles skips task files, caches and empty outputs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nbd-collect-'));
  try {
    await fs.writeFile(path.join(dir, 'task.py'), 'print(1)');
    await fs.writeFile(path.join(dir, 'sitecustomize.py'), '# sandbox');
    await fs.writeFile(path.join(dir, 'out.txt'), 'hello');
    await fs.mkdir(path.join(dir, '__pycache__'));
    await fs.writeFile(path.join(dir, '__pycache__', 'x.pyc'), 'junk');
    await fs.writeFile(path.join(dir, 'empty.bin'), '');
    await fs.mkdir(path.join(dir, 'sub'));
    await fs.writeFile(path.join(dir, 'sub', 'report.pdf'), '%PDF-fake');

    const files = await collectFiles(dir);
    const names = files.map((f) => path.basename(f.path)).sort();
    assert.deepEqual(names, ['out.txt', 'report.pdf']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
