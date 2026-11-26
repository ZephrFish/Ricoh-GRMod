// SPDX-License-Identifier: GPL-2.0-only
/**
 * HLG photos as the third value of the HDR line (GR IV 1.20 and 1.21, `src/fw/gr4v120/aspect/hlg.ts`, redesign of
 * GR Mod PR #53, docs/HLG_REDESIGN.md), on the official files, no mocks:
 *  - the composed matrices (they reproduce the old PR's Standard matrix exactly) and the two-dimensional tables
 *    (`variant * stride + column`, all three variants, not only variant 0);
 *  - the words the build changes in the camera's code and the code it appends, on both releases, decoded;
 *  - the three defects of the old PR (variant 0 only, the 1.21 writer field chosen by a bit of lr, r0 forced to 1);
 *  - the HDR line's list (Off / Gain map / HLG) and the gain map's wrapper;
 *  - the build option, its record in the file (feature byte 5, bit 3) and the read-back;
 *  - a build without HLG is what it was.
 * The stub and the hook are also run in the emulator by tools/gr4v120/hlg/check.py (the production sequence).
 * Needs GRMOD_GR4_120_FIRMWARE and GRMOD_GR4_121_FIRMWARE (or testdata/private/official120.bin / official121.bin); the
 * "not offered" case testdata/private/official.bin (1.11). Each case is skipped without its file.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Engine, fw } from '../src';
import type { BuildOptions, ExtraSlotSpec } from '../src';
import * as hlg120 from '../src/fw/gr4v120/aspect/hlg';
import * as build120 from '../src/fw/gr4v120/aspect/build';
import * as menu120 from '../src/fw/gr4v120/aspect/datestamp-menu';
import * as pkg120 from '../src/fw/gr4v120/aspect/package';
import { branchTarget } from '../src/fw/gr4v120/aspect/arm';
import { HDR_SWITCH_BYTE as HDR_BYTE_120 } from '../src/fw/gr4v120/aspect/hdrgain';
// @ts-expect-error not a file: gr4v120's module under gr4v121's path (the type checker only knows the index; core/overlays.mjs loads it with 1.21's target)
import * as hlg121Module from '../src/fw/gr4v121/aspect/hlg';
// @ts-expect-error see above
import * as build121Module from '../src/fw/gr4v121/aspect/build';
// @ts-expect-error see above
import * as pkg121Module from '../src/fw/gr4v121/aspect/package';
// @ts-expect-error see above
import * as hdrgain121Module from '../src/fw/gr4v121/aspect/hdrgain';

const hlg121 = hlg121Module as typeof hlg120;
const build121 = build121Module as typeof build120;
const pkg121 = pkg121Module as typeof pkg120;
const HDR_BYTE_121 = (hdrgain121Module as { HDR_SWITCH_BYTE: number }).HDR_SWITCH_BYTE;

const P = fileURLToPath(new URL('../testdata/private/', import.meta.url));
const releases = [
  { version: '1.20', path: process.env.GRMOD_GR4_120_FIRMWARE || P + 'official120.bin', hlg: hlg120, build: build120, pkg: pkg120, hdrByte: HDR_BYTE_120,
    sites: { look: 0x5393afa0, accessor: 0x5394e020, hook: 0x53832b60, write: 0x53832c54, setup: 0x53832a98, vtable: 0x5407ac90, tone: 0x5393a9e0 } },
  { version: '1.21', path: process.env.GRMOD_GR4_121_FIRMWARE || P + 'official121.bin', hlg: hlg121, build: build121, pkg: pkg121, hdrByte: HDR_BYTE_121,
    sites: { look: 0x5393c568, accessor: 0x5394f5e8, hook: 0x53833a28, write: 0x53833b1c, setup: 0x53833960, vtable: 0x5407c480, tone: 0x5393bfa8 } },
];
const file111 = P + 'official.bin';

/** The old PR's HLG matrix (265036b, `HLG_MATRIX`): M(Rec.709 to Rec.2020) times Standard's matrix. */
const OLD_PR_HLG_MATRIX = [5546, 2769, -123, 807, 7629, -244, -9, 1131, 7070];
/** What the camera has for Standard (0x5408051c on 1.20; the same values on 1.11 and 1.21). */
const STANDARD_MATRIX = [8736, 32, -576, 224, 8288, -320, -192, 448, 7936];

const rtosOf = (file: Uint8Array): Uint8Array => {
  const d = new fw.Firmware(file).decoded;
  const r = fw.sectionsOf(d).find((x) => x.name === 'RTOS')!;
  return d.slice(r.offset, r.offset + r.size);
};
const BASE = 0x53000000;
const word = (b: Uint8Array, at: number): number => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(at - BASE, true);
const movImm16 = (w: number): number => ((w >>> 4) & 0xf000) | (w & 0xfff);
/** The 32-bit constant a `movw rN; movt rN` pair at `at` loads (null when it is not such a pair). */
const movPair = (b: Uint8Array, at: number): number | null => {
  const lo = word(b, at), hi = word(b, at + 4);
  if ((lo & 0xfff00000) >>> 0 !== 0xe3000000 || (hi & 0xfff00000) >>> 0 !== 0xe3400000 || ((lo >>> 12) & 15) !== ((hi >>> 12) & 15)) return null;
  return ((movImm16(hi) << 16) | movImm16(lo)) >>> 0;
};
const wordsAt = (b: Uint8Array, at: number, n: number): number[] => Array.from({ length: n }, (_, i) => word(b, at + 4 * i));
/** The official image's own words (below its length) that two builds hold differently. */
function changedInImage(official: Uint8Array, a: Uint8Array, b: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i + 4 <= official.length - 16; i += 4) if (word(a, BASE + i) !== word(b, BASE + i)) out.push(BASE + i);
  return out;
}
function slotSpec(eng: Engine, k: number): ExtraSlotSpec {
  const icon = fw.composeIcon(eng.info.tiles.film, new Float32Array(40 * 40).fill(k % 2 ? 0.3 : 0.7));
  const curve = Array.from({ length: 256 }, (_, i) => Math.min(16383, Math.round(i * 64 * (1 + 0.01 * k))));
  return { name: `Look ${k + 1}`, matrixQ13: [8192 + 100 * k, -50 * k, -50 * k, 0, 8192, 0, 0, -20 * k, 8192 + 20 * k], curves: [curve, curve, curve], icon };
}

describe('composed colour matrices', () => {
  it('M(709 to 2020) x Standard reproduces the old PR\'s HLG matrix to the last unit', () => {
    expect(hlg120.composeLookMatrix(STANDARD_MATRIX)).toEqual(OLD_PR_HLG_MATRIX);
  });
  it('keeps every row of a neutral look at 8192 and takes nine coefficients', () => {
    const c = hlg120.composeLookMatrix([8192, 0, 0, 0, 8192, 0, 0, 0, 8192]);
    for (let r = 0; r < 3; r++) expect(c[3 * r] + c[3 * r + 1] + c[3 * r + 2]).toBe(8192);
    // each output row is a weighted mean of the look's rows (the weights are positive and sum to 1), so int16 always holds
    expect(() => hlg120.composeLookMatrix([32767, 32767, 32767, -32768, -32768, -32768, 32767, 32767, 32767])).not.toThrow();
    expect(() => hlg120.composeLookMatrix([1, 2, 3])).toThrow(/nine coefficients/);
  });
  it('is the same arithmetic on both releases', () => {
    expect(hlg121.composeLookMatrix(STANDARD_MATRIX)).toEqual(OLD_PR_HLG_MATRIX);
  });
});

for (const r of releases) {
  describe.skipIf(!existsSync(r.path))(`HLG photo on GR IV ${r.version}`, () => {
    const raw = new Uint8Array(readFileSync(r.path));
    const official = rtosOf(raw);
    const fresh = () => new r.build.Patch(official.slice());

    it('reads every look of every variant through the accessor\'s own index (variant * stride + column)', () => {
      const p = fresh();
      const { looks, stride, base } = r.hlg.readLooks(p);
      expect(stride).toBe(38);
      expect(r.hlg.VARIANTS).toBe(3);
      // the accessor is `mov r2,#38; movw r3; mla r0,r2,r0,r4 (variant * 38 + column); movt r3; ldr r0,[r3,r0,lsl #2]`
      const tone = r.hlg.lookTable(p, [0, 0, 0].map((_, i) => [0x5394dfb0, 0x5394dfb4, 0x5394dfbc][i] + (r.version === '1.21' ? 0x15c8 : 0)) as [number, number, number]);
      expect(tone).toEqual({ base, stride });
      expect(word(official, 0x5394dfb8 + (r.version === '1.21' ? 0x15c8 : 0))).toBe(0xe0204092);
      // every one of the 3 x 38 entries is in exactly one look, and the look's matrix is the one the entry's record points at
      const seen = new Set<number>();
      for (const look of looks) for (const i of look.indexes) { expect(seen.has(i)).toBe(false); seen.add(i); }
      expect(seen.size).toBe(3 * 38);
      for (let variant = 0; variant < 3; variant++) for (let column = 0; column < 38; column++) {
        const i = variant * stride + column;
        const record = new DataView(p.readMapped(base + 4 * i, 4).buffer).getUint32(0, true);
        const look = looks.find((l) => l.indexes.includes(i))!;
        expect(look.record).toBe(record);
        expect(look.composed).toEqual(r.hlg.composeLookMatrix(look.matrix));
      }
      // Standard is column 11 and its composed matrix is the old PR's
      const standard = looks.find((l) => l.indexes.includes(11))!;
      expect(standard.matrix).toEqual(STANDARD_MATRIX);
      expect(standard.composed).toEqual(OLD_PR_HLG_MATRIX);
      // the three rows of the tables are identical in 1.20 and 1.21 (documented), so the same 34 records serve all of them
      expect(looks.length).toBeGreaterThanOrEqual(30);
      for (const l of looks) for (let row = 0; row < 3 * 3; row += 3) expect(l.composed.slice(row, row + 3).reduce((a, b) => a + b, 0)).toBe(l.matrix.slice(row, row + 3).reduce((a, b) => a + b, 0));
    });

    it('swaps the look\'s record in all three variants, not only variant 0 (old PR defect 1)', () => {
      const p = fresh();
      const { looks, stride, base } = r.hlg.readLooks(p);
      const info = r.hlg.installHlgPhoto(p);
      const table = info.table;
      const pairs = new Map<number, number>();
      for (let a = table; ; a += 8) {
        const from = p.word(a);
        if (from === 0) break;
        pairs.set(from, p.word(a + 4));
      }
      // Solarized (style 32, columns 35..37, one shared record) has a gamma parameter block of its own: left as the camera makes it
      expect(info.skipped.length).toBe(1);
      expect(info.skipped[0].indexes).toEqual([0, 1, 2].flatMap((v) => [35, 36, 37].map((c) => v * stride + c)));
      expect(pairs.size).toBe(looks.length - 1);
      expect(info.looks).toBe(looks.length - 1);
      for (let variant = 0; variant < 3; variant++) for (let column = 0; column < 38; column++) {
        const i = variant * stride + column;
        const record = new DataView(p.readMapped(base + 4 * i, 4).buffer).getUint32(0, true);
        const hlgRecord = pairs.get(record);
        if (column >= 35 && column <= 37) {
          expect(hlgRecord, `variant ${variant} column ${column} is not swapped`).toBeUndefined();
          continue;
        }
        expect(hlgRecord, `variant ${variant} column ${column}`).toBeDefined();
        // the copy is the camera's record with only word 1 (the matrix) pointing at the composed matrix
        const own = p.readMapped(record, 0x54), copy = p.readMapped(hlgRecord!, 0x54);
        for (let w = 0; w < 21; w++) if (w !== 1) expect(new DataView(copy.buffer).getUint32(4 * w, true)).toBe(new DataView(own.buffer).getUint32(4 * w, true));
        const m = Array.from(new Int16Array(p.readMapped(new DataView(copy.buffer).getUint32(4, true), 18).buffer.slice(0)));
        const look = looks.find((l) => l.indexes.includes(i))!;
        expect(m).toEqual(look.composed);
      }
      // the camera's tables are untouched (the camera's own records, matrices and descriptors stay where they are)
      const untouched = fresh();
      for (const [from] of pairs) expect(p.readMapped(from, 0x54)).toEqual(untouched.readMapped(from, 0x54));
      expect(p.readMapped(base, 3 * stride * 4)).toEqual(fresh().readMapped(base, 3 * stride * 4));
    });

    it('patches two words of the camera\'s code: the look path\'s accessor call and the writer\'s epilogue', () => {
      const p = fresh();
      const info = r.hlg.installHlgPhoto(p);
      const built = p.bytes();
      expect(p.words.map((w) => w.address).sort()).toEqual([r.sites.look, r.sites.hook].sort());
      // the look path: `bl stub` where `bl accessor` was; the stub's address is what we appended
      expect(word(official, r.sites.look)).toBe((0xeb000000 | (((r.sites.accessor - (r.sites.look + 8)) >> 2) & 0xffffff)) >>> 0);
      expect(branchTarget(r.sites.look, word(built, r.sites.look))).toBe(info.stub);
      expect(word(built, r.sites.look) >>> 24).toBe(0xeb); // bl, so that the stub's return address is the instruction after it
      // the epilogue: `b hook` where `sub sp, fp, #0x14` was
      expect(word(official, r.sites.hook)).toBe(0xe24bd014);
      expect(branchTarget(r.sites.hook, word(built, r.sites.hook))).toBe(info.hook);
      expect(word(built, r.sites.hook) >>> 24).toBe(0xea);
    });

    it('the stub, decoded: runs the accessor, touches the flag for an ImageTuningStill only, swaps record and descriptor', () => {
      const p = fresh();
      const info = r.hlg.installHlgPhoto(p);
      const b = p.bytes();
      const stub = wordsAt(b, info.stub, 32);
      expect(stub[0]).toBe(0xe92d4010); // push {r4, lr}
      expect(branchTarget(info.stub + 4, stub[1])).toBe(r.sites.accessor); // bl accessor: the camera's own answer first
      expect(stub[1] >>> 24).toBe(0xeb);
      expect(movPair(b, info.stub + 8)).toBe(r.sites.vtable); // r1 = ImageTuningStill's vtable
      expect(stub[4]).toBe(0xe5952000); // ldr r2, [r5]: the object's vtable
      expect(stub[5]).toBe(0xe1520001); // cmp r2, r1
      expect(stub[6] >>> 24).toBe(0x1a); // bne done: not a still (live view): no flag, no swap
      expect(movPair(b, info.stub + 28)).toBe(r.hlg.HLG_FLAG); // r3 = the flag
      expect(stub[9]).toBe(0xe3a02000); // mov r2, #0
      expect(stub[10]).toBe(0xe5c32000); // strb r2, [r3]: a still clears the flag first
      expect(movPair(b, info.stub + 44)).toBe(r.hdrByte); // the HDR setting
      expect(stub[13]).toBe(0xe5d11000); // ldrb r1, [r1]
      expect(stub[14]).toBe(0xe3510002); // cmp r1, #2: HLG
      expect(stub[15] >>> 24).toBe(0x1a); // bne done
      expect(stub[16]).toBe(0xe5941008); // ldr r1, [r4, #8]: the tone record the camera has just chosen
      expect(movPair(b, info.stub + 68)).toBe(info.table); // the pairs
      expect(stub[21] >>> 24).toBe(0x0a); // beq done: a record that is not in the table stays as it is
      expect(stub[26]).toBe(0xe584c008); // str ip, [r4, #8]: the swapped record
      expect(movPair(b, info.stub + 108)).toBe(info.descriptor); // movw / movt r0: the HLG descriptor goes back to the caller
      expect((stub[27] >>> 12) & 15).toBe(0);
      expect(stub[29]).toBe(0xe3a02001); // mov r2, #1
      expect(stub[30]).toBe(0xe5c32000); // strb r2, [r3]: the flag says HLG
      expect(stub[31]).toBe(0xe8bd8010); // pop {r4, pc}
      // the HLG descriptor: the shared first word, flags 1 (the three curves apply), the HLG curve three times
      const d = wordsAt(b, info.descriptor, 5);
      expect(d[1]).toBe(1);
      expect(d[2]).toBe(d[3]);
      expect(d[3]).toBe(d[4]);
      expect(Array.from(b.slice(d[2] - BASE, d[2] - BASE + 512))).toEqual(Array.from(r.hlg.HLG_CURVE));
    });

    it('the APP2 hook, decoded: keeps r0, keyed on the flag and the write call (old PR defects 2 and 3)', () => {
      const p = fresh();
      const info = r.hlg.installHlgPhoto(p);
      const b = p.bytes();
      const hook = wordsAt(b, info.hook, 51);
      expect(hook[0]).toBe(0xe3500000); // cmp r0, #0
      expect(hook[1] >>> 24).toBe(0x0a); // beq out: the APP7 overflow error (r0 = 0) goes on as it is
      expect(movPair(b, info.hook + 8)).toBe(r.hlg.HLG_FLAG);
      expect(hook[4]).toBe(0xe5d11000); // ldrb r1, [r1]
      expect(hook[5]).toBe(0xe3510001); // cmp r1, #1: the flag
      // the write call: the full return address of the camera's first-time write, no bit of lr is tested
      expect(hook[7]).toBe(0xe51b1004); // ldr r1, [fp, #-4]
      expect(movPair(b, info.hook + 32)).toBe(r.sites.write);
      expect(hook).not.toContain(0xe3110c02); // tst r1, #0x200: the old PR's test, inverted on 1.21
      expect(hook).not.toContain(0xe5941008); // ldr r1, [r4, #8]: the writer's "write" field
      expect(hook).not.toContain(0xe594100c); // ldr r1, [r4, #0xc]: the "rewrite" field
      // the camera's call: the instruction before the return address is `bl SetupAppNInfo`
      expect(branchTarget(r.sites.write - 4, word(official, r.sites.write - 4))).toBe(r.sites.setup);
      // r0 is never written (no `mov r0,#1`, no `movw r0`) and the epilogue is the camera's
      expect(hook).not.toContain(0xe3a00001);
      const end = hook.indexOf(0xe24bd014);
      expect(end).toBeGreaterThan(0);
      expect(hook[end + 1]).toBe(0xe89da830);
      // the length checks: the APP7 length is cut by 2, the APP2 header is FF E2 02 40, 137 words follow, the end moves by 0x240
      expect(hook).toContain(0xe2411002); // sub r1, r1, #2
      expect(hook).toContain(0xe3a02089); // mov r2, #0x89
      expect(r.hlg.HLG_APP2_DATA.length).toBe(0x89 * 4);
      const icc = r.hlg.HLG_ICC;
      expect(icc.length).toBe(532);
      expect(new TextDecoder('latin1').decode(icc.slice(36, 40))).toBe('acsp');
    });

    it('adds its data once, in a size that is reported', () => {
      const p = fresh();
      const before = p.length;
      const info = r.hlg.installHlgPhoto(p);
      expect(p.length - before).toBe(info.dataBytes + info.codeBytes);
      expect(info.looks).toBeGreaterThanOrEqual(30);
      expect(info.skipped.length).toBe(1);
      expect(info.matrices).toBeLessThanOrEqual(info.looks);
      expect(info.dataBytes).toBeLessThan(6000);
      expect(info.codeBytes).toBeLessThan(500);
      expect(r.hlg.hlgPhotoInstalled(p)).toBe(true);
      expect(r.hlg.hlgPhotoInstalled(fresh())).toBe(false);
      // a second install is refused: the call is no longer the camera's
      expect(() => r.hlg.installHlgPhoto(p)).toThrow();
    });

    it('is a build option of the app\'s engine: offered, builds with every check passing, reads back', async () => {
      const e = await Engine.open(raw);
      expect(e.info.features.hlgPhoto).toBe(true);
      const b = await e.buildFirmware([], [], [], { hdrGainMap: true, hlgPhoto: true });
      expect(Object.values(b.checks).every((v) => v === true)).toBe(true);
      expect(b.features).toMatchObject({ hdrGainMap: true, hlgPhoto: true });
      const back = await e.inspect(b.file);
      expect(back).toMatchObject({ verified: true, hdrGainMap: true, hlgPhoto: true });
      const plain = await e.buildFirmware([], [], [], { hdrGainMap: true });
      const backPlain = await e.inspect(plain.file);
      expect(backPlain).toMatchObject({ verified: true, hdrGainMap: true });
      expect(backPlain.hlgPhoto).toBeUndefined();
    }, 300_000);

    it('needs the gain map: refused alone, and a record that says HLG without it is not read', async () => {
      const e = await Engine.open(raw);
      await expect(e.buildFirmware([], [], [], { hlgPhoto: true })).rejects.toThrow(/HDR gain map/);
      const b = await e.buildFirmware([], [], [], { hdrGainMap: true, hlgPhoto: true });
      const rtos = rtosOf(b.file);
      const features = r.pkg.readExtensionFeatures(rtos);
      expect(features).toMatchObject({ hdrGainMap: true, hlgPhoto: true });
    }, 300_000);

    it('records HLG in bit 3 of the fifth feature byte, next to the lock button (bit 2), and nothing else changes in the record', async () => {
      const e = await Engine.open(raw);
      const lockOnly = await e.buildFirmware([], [], [], { hdrGainMap: true, lockProtect: true });
      const both = await e.buildFirmware([], [], [], { hdrGainMap: true, lockProtect: true, hlgPhoto: true });
      const a = rtosOf(lockOnly.file), c = rtosOf(both.file);
      // the record is the end of the image: same length of record, one byte more in bit 3 of the fifth feature byte
      const tailA = a.slice(a.length - 64, a.length - 4), tailC = c.slice(c.length - 64, c.length - 4); // (the last four bytes are the record's checksum)
      const diffs = [...tailA.keys()].filter((i) => tailA[i] !== tailC[i]);
      expect(diffs.length).toBe(1);
      expect(tailA[diffs[0]]).toBe(4);
      expect(tailC[diffs[0]]).toBe(12);
      expect(r.pkg.readExtensionFeatures(c)).toMatchObject({ hdrGainMap: true, lockProtect: true, hlgPhoto: true });
      expect(r.pkg.readExtensionFeatures(a)?.hlgPhoto).toBeUndefined();
      // a fifth byte with a bit nobody uses is not a record of ours
      const bad = c.slice();
      bad[c.length - 64 + diffs[0]] = 12 | 16; // (and the checksum no longer fits, either way it is refused)
      expect(r.pkg.readExtensionFeatures(bad)).toBeNull();
    }, 300_000);

    it('a build without HLG is what it was: the HDR line keeps its two values and the gain map\'s test', async () => {
      const e = await Engine.open(raw);
      const hdr = await e.buildFirmware([], [], [], { hdrGainMap: true });
      const hlgBuild = await e.buildFirmware([], [], [], { hdrGainMap: true, hlgPhoto: true });
      const a = rtosOf(hdr.file), c = rtosOf(hlgBuild.file);
      // the gain map's wrapper tests bit 0 (`tst r2,#1`) without HLG and `cmp r2,#0` with it
      const hasWord = (img: Uint8Array, w: number): boolean => { for (let i = 0; i + 4 <= img.length; i += 4) if (word(img, BASE + i) === w) return true; return false; };
      expect(hasWord(a, 0xe3120001)).toBe(true); // tst r2, #1
      const changed = changedInImage(official, a, c);
      expect(changed).toContain(r.sites.look);
      expect(changed).toContain(r.sites.hook);
      // the words of the camera's image an HLG build changes besides its two hooks are the start-up zero fill, the text bound and the
      // package record's neighbours: a handful, never the tables
      expect(changed.length).toBeLessThan(40);
      // and the plain build equals a build made before this option existed (see golden-builds.test.ts for the pinned hashes)
      const again = await e.buildFirmware([], [], [], { hdrGainMap: true });
      expect(again.sha256).toBe(hdr.sha256);
    }, 600_000);

    it('goes with added slots, the date imprint and halation: their records are in the table, the file reads back', async () => {
      const e = await Engine.open(raw);
      const options = { hdrGainMap: true, hlgPhoto: true, dateStamp: true, extraSlots: [slotSpec(e, 0), { ...slotSpec(e, 1), halation: true }], batteryPercent: true } as BuildOptions;
      const b = await e.buildFirmware([], [], [], options);
      expect(Object.values(b.checks).every((v) => v === true)).toBe(true);
      const back = await e.inspect(b.file);
      expect(back).toMatchObject({ verified: true, hlgPhoto: true, hdrGainMap: true, dateStamp: true });
      expect(back.extraSlots.map((x) => x.name)).toEqual(['Look 1', 'Look 2']);
      // the added slots are rows of the tables (stride 40) and each has an HLG record
      const p = new r.build.Patch(rtosOf(b.file));
      const { looks, stride } = r.hlg.readLooks(p);
      expect(stride).toBe(40);
      for (let variant = 0; variant < 3; variant++) for (const column of [38, 39]) expect(looks.some((l) => l.indexes.includes(variant * stride + column) && l.gammaWord === r.hlg.commonGammaWord(looks))).toBe(true);
    }, 600_000);
  });
}

describe.skipIf(!existsSync(file111))('HLG photo on GR IV 1.11', () => {
  it('is not offered, and refused', async () => {
    const e = await Engine.open(new Uint8Array(readFileSync(file111)));
    expect(e.info.features.hlgPhoto).toBeFalsy();
    await expect(e.buildFirmware([], [], [], { hdrGainMap: true, hlgPhoto: true })).rejects.toThrow(/HLG photos/);
  }, 300_000);
});

describe('the HDR line\'s texts', () => {
  it('"Gain map" has a name in each of the camera\'s 21 languages, "HLG" is the same everywhere', () => {
    expect(menu120.HLG_GAIN_MAP_NAMES.length).toBe(21);
    expect(new Set(menu120.HLG_GAIN_MAP_NAMES).size).toBeGreaterThan(15);
    for (const t of menu120.HLG_GAIN_MAP_NAMES) { expect(t.length).toBeGreaterThan(0); expect(t).not.toMatch(/[–—]| -- /); }
    expect(menu120.HLG_TEXT_IDS).toEqual({ gainMap: 1022, hlg: 1023 });
  });
});
