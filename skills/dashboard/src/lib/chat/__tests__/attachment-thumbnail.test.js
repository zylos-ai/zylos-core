import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAttachmentThumbnailReader } from '../attachment-thumbnail.js';

test('an unavailable thumbnail decoder falls back without trying to reload it', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-thumbnail-'));
  t.after(() => fs.rmdirSync(directory));
  const warning = t.mock.method(console, 'warn', () => {});
  let loads = 0;
  const openThumbnail = createAttachmentThumbnailReader(async () => {
    loads++;
    throw new Error('decoder unavailable');
  });

  assert.equal(await openThumbnail(path.join(directory, 'first.jpg')), null);
  assert.equal(await openThumbnail(path.join(directory, 'second.jpg')), null);
  assert.equal(loads, 1);
  assert.equal(warning.mock.callCount(), 1);
});
