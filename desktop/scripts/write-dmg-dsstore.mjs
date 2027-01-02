#!/usr/bin/env node
'use strict';

/**
 * Deterministic macOS DMG Finder layout (.DS_Store) generator.
 *
 * Byte-for-byte port of github.com/egoist/mygo/cmd/mygo/dsstore.go (v1.0.0-beta.18):
 * writes the Bud1 buddy-allocated B-tree and binary plist records (vSrn, bwsp,
 * icvp, icvl, and Iloc for <app> + Applications) so build-mygo-mac.sh can invoke
 * `mygo build -skip-dmg`, restore hidden directories, re-sign once, and create the
 * ULMO disk image in a single pass instead of building and discarding a throwaway DMG.
 *
 * Usage:
 *   node desktop/scripts/write-dmg-dsstore.mjs --app "dsh-trading.app" --out /path/to/.DS_Store
 */

import fs from 'node:fs';
import { isEntryPoint } from './_lib.mjs';

const DMG_WINDOW_X = 200;
const DMG_WINDOW_Y = 400;
const DMG_WINDOW_WIDTH = 660;
const DMG_WINDOW_HEIGHT = 400;
const DMG_ICON_SIZE = 128;
const DMG_APP_X = 180;
const DMG_APP_Y = 190;
const DMG_APPLICATIONS_X = 480;
const DMG_APPLICATIONS_Y = 185;

function u32be(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0, 0);
  return b;
}

function encodeUtf16BE(str) {
  const units = [];
  for (let i = 0; i < str.length; i += 1) {
    units.push(str.charCodeAt(i));
  }
  const buf = Buffer.alloc(units.length * 2);
  for (let i = 0; i < units.length; i += 1) {
    buf.writeUInt16BE(units[i], i * 2);
  }
  return { count: units.length, buf };
}

function isAscii(str) {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) >= 0x80) return false;
  }
  return true;
}

/** Tagged scalar constructors matching Go's distinct int vs float64 types in binaryPlist. */
const pBool = (value) => ({ tag: 'bool', value: Boolean(value) });
const pInt = (value) => ({ tag: 'int', value: Math.trunc(value) });
const pFloat = (value) => ({ tag: 'float64', value: Number(value) });
const pStr = (value) => ({ tag: 'string', value: String(value) });

function sizeOfOffset(n) {
  if (n < 0x100) return 1;
  if (n < 0x10000) return 2;
  if (n < 0x100000000) return 4;
  return 8;
}

function putUintBE(v, size) {
  const buf = Buffer.alloc(size);
  let x = BigInt(v);
  for (let i = size - 1; i >= 0; i -= 1) {
    buf[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return buf;
}

function encodePlistInt(v) {
  if (v < 0) {
    const b = Buffer.alloc(9);
    b[0] = 0x13;
    b.writeBigInt64BE(BigInt(v), 1);
    return b;
  }
  if (v < 0x100) return Buffer.from([0x10, v]);
  if (v < 0x10000) return Buffer.concat([Buffer.from([0x11]), putUintBE(v, 2)]);
  if (v < 0x100000000) return Buffer.concat([Buffer.from([0x12]), putUintBE(v, 4)]);
  return Buffer.concat([Buffer.from([0x13]), putUintBE(v, 8)]);
}

function encodePlistSize(marker, n) {
  if (n < 15) return Buffer.from([marker | n]);
  return Buffer.concat([Buffer.from([marker | 0x0f]), encodePlistInt(n)]);
}

/** Encode a flat dictionary of tagged scalars as an Apple binary plist (bplist00). */
export function encodeBinaryPlist(dict) {
  const keys = Object.keys(dict).sort();
  const objs = [{ tag: 'dict', keys }];
  const refs = new Map();

  const ref = (item) => {
    const k = `${item.tag}:${Object.is(item.value, -0) ? '-0' : String(item.value)}`;
    if (refs.has(k)) return refs.get(k);
    const idx = objs.length;
    refs.set(k, idx);
    objs.push(item);
    return idx;
  };

  const keyRefs = keys.map((k) => ref(pStr(k)));
  const valRefs = keys.map((k) => ref(dict[k]));
  const refSize = sizeOfOffset(objs.length);

  const chunks = [Buffer.from('bplist00', 'ascii')];
  let cursor = 8;
  const offsets = [];

  for (const obj of objs) {
    offsets.push(cursor);
    let b;
    switch (obj.tag) {
      case 'dict': {
        const parts = [encodePlistSize(0xd0, keys.length)];
        for (const r of keyRefs) parts.push(putUintBE(r, refSize));
        for (const r of valRefs) parts.push(putUintBE(r, refSize));
        b = Buffer.concat(parts);
        break;
      }
      case 'bool':
        b = Buffer.from([obj.value ? 0x09 : 0x08]);
        break;
      case 'int':
        b = encodePlistInt(obj.value);
        break;
      case 'float64': {
        b = Buffer.alloc(9);
        b[0] = 0x23;
        b.writeDoubleBE(obj.value, 1);
        break;
      }
      case 'string':
        if (isAscii(obj.value)) {
          b = Buffer.concat([encodePlistSize(0x50, obj.value.length), Buffer.from(obj.value, 'ascii')]);
        } else {
          const { count, buf } = encodeUtf16BE(obj.value);
          b = Buffer.concat([encodePlistSize(0x60, count), buf]);
        }
        break;
      default:
        throw new Error(`binaryPlist: unsupported tag ${obj.tag}`);
    }
    chunks.push(b);
    cursor += b.length;
  }

  const tableOffset = cursor;
  const offsetSize = sizeOfOffset(tableOffset);
  const trailerParts = [];
  for (const off of offsets) trailerParts.push(putUintBE(off, offsetSize));
  trailerParts.push(Buffer.from([0, 0, 0, 0, 0, 0, offsetSize, refSize]));
  trailerParts.push(putUintBE(objs.length, 8));
  trailerParts.push(putUintBE(0, 8));
  trailerParts.push(putUintBE(tableOffset, 8));
  chunks.push(Buffer.concat(trailerParts));
  return Buffer.concat(chunks);
}

function dsLong(name, code, v) {
  return { name, code, kind: 'long', value: u32be(v) };
}

function dsBlob(name, code, buf) {
  return { name, code, kind: 'blob', value: buf };
}

function dsIconLocation(name, x, y) {
  return dsBlob(
    name,
    'Iloc',
    Buffer.concat([u32be(x), u32be(y), Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00])]),
  );
}

function encodeRecord(r) {
  const { count, buf } = encodeUtf16BE(r.name);
  const parts = [u32be(count), buf, Buffer.from(r.code, 'ascii'), Buffer.from(r.kind, 'ascii')];
  if (r.kind === 'blob') parts.push(u32be(r.value.length));
  parts.push(r.value);
  return Buffer.concat(parts);
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Encode a .DS_Store buffer matching mygo's cmd/mygo/dsstore.go layout. */
export function buildDmgDsStore(appName) {
  if (typeof appName !== 'string' || appName.trim() === '') {
    throw new Error('appName must be a non-empty .app bundle name');
  }
  const bwsp = {
    ShowStatusBar: pBool(false),
    WindowBounds: pStr(`{{${DMG_WINDOW_X}, ${DMG_WINDOW_Y}}, {${DMG_WINDOW_WIDTH}, ${DMG_WINDOW_HEIGHT}}}`),
    ContainerShowSidebar: pBool(false),
    PreviewPaneVisibility: pBool(false),
    SidebarWidth: pInt(180),
    ShowTabView: pBool(false),
    ShowToolbar: pBool(false),
    ShowPathbar: pBool(false),
    ShowSidebar: pBool(false),
  };
  const icvp = {
    viewOptionsVersion: pInt(1),
    backgroundType: pInt(0),
    backgroundColorRed: pFloat(1.0),
    backgroundColorGreen: pFloat(1.0),
    backgroundColorBlue: pFloat(1.0),
    gridOffsetX: pFloat(0.0),
    gridOffsetY: pFloat(0.0),
    gridSpacing: pFloat(100.0),
    arrangeBy: pStr('none'),
    showIconPreview: pBool(false),
    showItemInfo: pBool(false),
    labelOnBottom: pBool(true),
    textSize: pFloat(16.0),
    iconSize: pFloat(DMG_ICON_SIZE),
    scrollPositionX: pFloat(0.0),
    scrollPositionY: pFloat(0.0),
  };
  const records = [
    dsLong('.', 'vSrn', 1),
    dsBlob('.', 'bwsp', encodeBinaryPlist(bwsp)),
    dsBlob('.', 'icvp', encodeBinaryPlist(icvp)),
    { name: '.', code: 'icvl', kind: 'type', value: Buffer.from('icnv', 'ascii') },
    dsIconLocation(appName, DMG_APP_X, DMG_APP_Y),
    dsIconLocation('Applications', DMG_APPLICATIONS_X, DMG_APPLICATIONS_Y),
  ].sort((a, b) => {
    const c = compareStrings(a.name.toLowerCase(), b.name.toLowerCase());
    return c !== 0 ? c : compareStrings(a.code, b.code);
  });

  const node = Buffer.concat([u32be(0), u32be(records.length), ...records.map(encodeRecord)]);
  const pageSize = 0x1000;
  if (node.length > pageSize) {
    throw new Error(`.DS_Store records need ${node.length} bytes, more than one page`);
  }

  const dsdbAddr = 0x20;
  const rootAddr = 0x800;
  const nodeAddr = 0x2000;
  const file = Buffer.alloc(4 + 0x4000);
  file[3] = 1;
  const mem = file.subarray(4);

  mem.write('Bud1', 0, 'ascii');
  mem.writeUInt32BE(rootAddr, 4);
  mem.writeUInt32BE(0x800, 8);
  mem.writeUInt32BE(rootAddr, 12);
  Buffer.from([0, 0, 0x10, 0x0c, 0, 0, 0, 0x87, 0, 0, 0x20, 0x0b, 0, 0, 0, 0]).copy(mem, 16);

  mem.writeUInt32BE(2, dsdbAddr);
  mem.writeUInt32BE(0, dsdbAddr + 4);
  mem.writeUInt32BE(records.length, dsdbAddr + 8);
  mem.writeUInt32BE(1, dsdbAddr + 12);
  mem.writeUInt32BE(pageSize, dsdbAddr + 16);

  const root = mem.subarray(rootAddr);
  root.writeUInt32BE(3, 0);
  const blockAddrs = [rootAddr | 11, dsdbAddr | 5, nodeAddr | 13];
  for (let i = 0; i < blockAddrs.length; i += 1) {
    root.writeUInt32BE(blockAddrs[i], 8 + 4 * i);
  }
  let p = 8 + 256 * 4;
  root.writeUInt32BE(1, p);
  root[p + 4] = 4;
  root.write('DSDB', p + 5, 'ascii');
  root.writeUInt32BE(1, p + 9);
  p += 13;
  for (let width = 0; width < 32; width += 1) {
    if (width < 6 || width === 11 || width === 13 || width === 31) {
      p += 4;
      continue;
    }
    root.writeUInt32BE(1, p);
    root.writeUInt32BE((1 << width) >>> 0, p + 4);
    p += 8;
  }

  node.copy(mem, nodeAddr);
  return file;
}

export function writeDmgDsStore(outPath, appName) {
  const data = buildDmgDsStore(appName);
  fs.writeFileSync(outPath, data, { mode: 0o644 });
  return data;
}

function parseArgs(argv) {
  let appName = '';
  let outPath = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--app' && argv[i + 1]) { appName = argv[i + 1]; i += 1; }
    else if (argv[i] === '--out' && argv[i + 1]) { outPath = argv[i + 1]; i += 1; }
    else throw new Error('unknown argument: ' + argv[i]);
  }
  if (!appName || !outPath) {
    throw new Error('usage: write-dmg-dsstore.mjs --app <App.app> --out <path>');
  }
  return { appName, outPath };
}

if (isEntryPoint(import.meta.url)) {
  const { appName, outPath } = parseArgs(process.argv.slice(2));
  writeDmgDsStore(outPath, appName);
}
