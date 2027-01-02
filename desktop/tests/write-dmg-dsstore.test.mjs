import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDmgDsStore, writeDmgDsStore } from '../scripts/write-dmg-dsstore.mjs';

// Golden SHA-256 produced by github.com/egoist/mygo@v1.0.0-beta.18/cmd/mygo/dsstore.go writeDSStore("dsh-trading.app").
const MYGO_DSSTORE_SHA256 = 'f23b79cb332487de7d56e56439ec973092dfd0c13da72f2209dc71efec6248c1';

test('operator generates a valid Bud1/DSDB .DS_Store byte-identical to mygo dsstore.go', (t) => {
  // Given a macOS app bundle name for the DMG Finder layout
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dsstore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, '.DS_Store');

  // When writing the deterministic .DS_Store file
  const buf = writeDmgDsStore(out, 'dsh-trading.app');

  // Then the file is byte-for-byte identical to mygo's dsstore.go output
  assert.equal(buf.length, 4 + 0x4000);
  assert.deepEqual(fs.readFileSync(out), buf);
  assert.equal(createHash('sha256').update(buf).digest('hex'), MYGO_DSSTORE_SHA256);
  assert.equal(buf.readUInt32BE(0), 1);
  assert.equal(buf.subarray(4, 8).toString('ascii'), 'Bud1');
  assert.equal(buf.readUInt32BE(4 + 0x20 + 8), 6); // 6 B-tree records
  assert.ok(buf.includes(Buffer.from('DSDB', 'ascii')));
  assert.ok(buf.includes(Buffer.from('bplist00', 'ascii')));
  assert.ok(buf.includes(Buffer.from('icnv', 'ascii')));
  assert.ok(buf.includes(Buffer.from('Iloc', 'ascii')));

  // And repeated generation is byte-for-byte deterministic
  assert.deepEqual(buildDmgDsStore('dsh-trading.app'), buf);
  assert.throws(() => buildDmgDsStore(''), /non-empty/);
});
