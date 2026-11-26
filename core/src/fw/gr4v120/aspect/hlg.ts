// SPDX-License-Identifier: GPL-2.0-only
/**
 * HLG photos (BT.2100 HLG, tagged for Apple, Windows, Android and Chromium) as the third value of the
 * camera's HDR setting: Gain map / Off / HLG (GR IV 1.20, and 1.21 through its address table). The idea,
 * the HLG curve and the ICC profile are cqkking's (GR Mod PR #53); this is the redesign the maintainer
 * asked for on that PR: HDR Tone and every look stay as they are, HLG is chosen per shot in the HDR line.
 * Research and addresses: docs/HLG_REDESIGN.md.
 *
 * What it does while the HDR setting (`HDR_SWITCH_BYTE`, `hdrgain.ts`) is 2 = HLG:
 *  1. The camera's tone selector (0x5393A9E0, one function for stills and live view) fills a tuning block
 *     (r4) with the pointers the development step then uses: [+8] the look's tone record (its word 1 is
 *     the colour matrix), [+0xC] its multi-axis record, [+0x14] its gamma descriptor, [+0x18] its YCbCr
 *     record. On the look path it asks four accessors for them, back to back; the last one (the gamma
 *     descriptor, 0x5394E020, called at 0x5393AFA0) is called through `bl stub` instead.
 *  2. The stub runs the accessor. When the object being developed is an ImageTuningStill (its vtable
 *     0x5407AC90, which is how live view, the same code, is left alone) and the setting is HLG, it looks
 *     up the tone record the camera has just chosen in a table of this module and swaps [+8] for the
 *     look's HLG record and returns the HLG gamma descriptor in r0 (the caller stores it at [+0x14]).
 *     The look's multi-axis record, its YCbCr record, its saturation matrix (word 2 of the record) and
 *     its parameters are not touched.
 *  3. The HLG record of a look is a copy of the look's own record whose matrix (word 1) is
 *     M(Rec.709 to Rec.2020) times the look's own matrix, in Q13, made here at build time from the tables
 *     as the build leaves them (presets, added slots). So the look keeps its colour; the HLG curve
 *     replaces its curve. A look with a curve of its own (Hi-Contrast B&W, Cinema Yellow and Green,
 *     presets on them, added slots with curves) loses that curve under HLG in this version.
 *  4. The stub keeps the answer in HLG_FLAG, one byte: 1 when it swapped, else 0, for stills only.
 *     The JPEG writer's hook (ExifJpegWriter::SetupAppNInfo's epilogue) adds the APP2 ICC profile when
 *     the flag is 1, so the tag follows what the pipeline did.
 *  Paths that do not read the look tables (the two paths of the tone selector that ignore the look) and
 *  a record that is not in the table stay as the camera made them, and the picture is not tagged.
 *
 * @decision DEC-HLG-REDESIGN-001: HLG is the third value of the gain map's HDR menu byte (0 Gain map, 1 Off,
 *   2 HLG), so a camera that has never seen HLG keeps 0 = Gain map and nothing changes for it. The
 *   build option `hlgPhoto` REQUIRES `hdrGainMap` (the engine refuses it alone, the package record refuses
 *   such a record): the HDR line, its byte, its list and the wrapper that skips the gain map for a value
 *   that is not 0 are the gain map's code, so HLG alone would need a second menu with other values and
 *   a "Gain map" entry that does nothing. Requiring it keeps one menu and one set of words; the cost is
 *   that the app turns the gain map on with HLG. Without `hlgPhoto` every word of the gain map's build
 *   is what it was (the two-value list and `tst #1` are only replaced in HLG builds).
 * @decision DEC-HLG-REDESIGN-002: HDR Tone is not touched (no repoint of T_REC / T_GAM / T_MA, no rename, no
 *   levels, no icons): the substitution is made at the look path's last accessor call, keyed on the record
 *   pointer the camera has just chosen, so every variant (0..2) and sub-variant (HDR Tone's column 27)
 *   is covered without knowing which applies. The old PR repointed only variant 0 (`T_xxx + 22 * 4`).
 * @decision DEC-HLG-REDESIGN-003: the flag (HLG_FLAG) is a byte of the sbrk arena at 0x55839046, between Movie
 *   4K's latch (0x55839045) and Sensor Shift's state (0x55839048). `battery.ts` documents that nothing in the
 *   firmware refers to the 64 bytes from 0x55839040 and that the start-up zero fill is extended over them
 *   (`extendBatteryZeroFill`, which an HLG build also asks for), so the byte starts at 0. The appended
 *   area was the other candidate; whether the image is writable at run time was not established, so it
 *   is not used. Only an ImageTuningStill touches the flag: live view runs the same code all the time and
 *   would clear it between the development and the write. The flag holds the last still developed, as
 *   LOOK_STASH does (`lookstash.ts`): a setting changed while a burst is processed can tag a picture the
 *   other way.
 * @decision DEC-HLG-REDESIGN-004: the APP2 hook tags only a file the camera writes the first time. The two
 *   callers of SetupAppNInfo are told apart by the return address (WRITE_RETURN, through `adr`), which is
 *   right on 1.20 and 1.21; the old test of bit 9 of the return address is inverted on 1.21 and picked the
 *   wrong writer field. A file the camera rewrites is never tagged (nothing says whether it was HLG).
 *   The hook keeps r0 (the APP7 overflow error reaches the caller; the old one forced 1) and skips when
 *   the header would not fit the writer's buffer (its length is [writer + 0x1C]: the camera fills the
 *   buffer with 0xFF from 0x5382BC18).
 * @decision DEC-HLG-REDESIGN-005: the composed matrices are rounded to Q13 and each row keeps the sum of the
 *   exact product's row (so a look whose rows sum to 8192 stays neutral), the difference going to the
 *   largest coefficient. This reproduces the old PR's HLG matrix for Standard exactly. A coefficient that
 *   does not fit an int16 refuses the build.
 * @decision DEC-HLG-REDESIGN-006: the first word of a gamma descriptor points at a small parameter block, and the research
 *   (and the old PR) took it to be the same in every look. It is not: 0x540B4DA0 (1.21: 0x540B6590) in 105 of the 114
 *   table entries, 0x540B1EAC (1.21: its own) in the three columns 35..37, which are the three sub-variants of style 32
 *   (Solarized; they share one tone record). What that block does was not established, so a descriptor of this module
 *   keeps the common word and a look whose descriptor has another word is NOT swapped: it stays as the camera makes it
 *   (SDR, untagged) under HLG. The word is read from the tables at build time, so the module has no address of a data
 *   word of its own and the 1.21 map needs no entry for it.
 */
import { FirmwareError } from '../../types';
import { assembleWords, branchWord } from './arm';
import { Patch, expectWord, u32le } from './build';
import { HDR_SWITCH_BYTE } from './hdrgain';
import { HLG_CURVE_B64, HLG_ICC_B64 } from './hlg-data';
import { adr } from '../target';

function fail(code: string, message: string): never {
  throw new FirmwareError(code, message);
}

/** The value of the HDR setting that means HLG (0 Gain map, 1 Off). */
export const HLG_VALUE = 2;
/** One byte of the sbrk arena (0x55839040..0x55839080): 1 while the last still developed is HLG. */
export const HLG_FLAG = adr(0x55839044) + 2;

/** The look path's last accessor call (`bl GAMMA_ACCESSOR`, then `ldr r3,[fp,#-0x34]; str r0,[r4,#0x14]`) and the accessor. */
export const LOOK_PATH_SITE = adr(0x5393afa0);
export const GAMMA_ACCESSOR = adr(0x5394e020);
/** ImageTuningStill's vtable (what [this] holds in the tone selector's r5; ImageTuningLiveview has 0x5407AD28). */
export const STILL_VTABLE = adr(0x5407ac90);
/** ImageTuningStill's slot 7, its call of the tone selector (0x5393A9E0), and the tone selector. */
const STILL_SLOT7 = adr(0x5393b644);
const STILL_TONE_CALL = adr(0x5393b88c);
const TONE_SELECTOR = adr(0x5393a9e0);
/** ExifJpegWriter::SetupAppNInfo's epilogue (`sub sp, fp, #0x14`), the function, and the return address of its write call. */
export const HOOK_SITE = adr(0x53832b60);
export const SETUP_APP_N_INFO = adr(0x53832a98);
export const WRITE_RETURN = adr(0x53832c54);

/** The accessors' `mov r2,#stride`, `movw r3` and `movt r3` (tone record table; gamma descriptor table). */
const TONE_SITES = [adr(0x5394dfb0), adr(0x5394dfb4), adr(0x5394dfbc)] as const;
const GAMMA_SITES = [adr(0x5394e034), adr(0x5394e038), adr(0x5394e040)] as const;
export const VARIANTS = 3;
/** A tone record (word 1: the matrix, word 2: the saturation matrix). A gamma descriptor is 20 bytes: word 0 shared, word 1 flags, words 2..4 the curves. */
const RECORD_BYTES = 0x54;
const MATRIX_BYTES = 18;
/** The APP2 segment the hook writes: marker, length 0x240 as the camera counts (marker included), then this. */
const APP2_EXTENT = 0x240;
const APP2_WORDS = 0x89;

const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const HLG_CURVE = unb64(HLG_CURVE_B64);
export const HLG_ICC = unb64(HLG_ICC_B64);
/**
 * 14 bytes of header, the 532-byte profile and two bytes of padding: 137 words. (Not made with `concat` of build.ts: build.ts imports
 * this module, and a use of its exports while this one loads would find them not yet defined.)
 */
export const HLG_APP2_DATA = ((): Uint8Array => {
  const out = new Uint8Array(14 + HLG_ICC.length + 2);
  out.set(Uint8Array.from('ICC_PROFILE\0\x01\x01', (c) => c.charCodeAt(0)));
  out.set(HLG_ICC, 14);
  return out;
})();

/** BT.2087 conversion of linear Rec.709 to linear Rec.2020. */
export const M_709_TO_2020: readonly (readonly number[])[] = [
  [0.6274039, 0.329283, 0.0433131],
  [0.0690973, 0.9195404, 0.0113623],
  [0.0163914, 0.0880133, 0.8955953],
];

/**
 * `M(709 to 2020)` times a look's matrix (nine int16 in Q13, row-major, the rows being the outputs), in
 * Q13. The rows keep the sum of the exact product's row, rounded (the difference goes to the largest
 * coefficient). Throws when a coefficient does not fit an int16.
 */
export function composeLookMatrix(m: ArrayLike<number>): number[] {
  if (m.length !== 9) fail('internal', 'HLG: a matrix has nine coefficients');
  const out: number[] = [];
  for (let i = 0; i < 3; i++) {
    const exact = [0, 1, 2].map((j) => M_709_TO_2020[i][0] * m[j] + M_709_TO_2020[i][1] * m[3 + j] + M_709_TO_2020[i][2] * m[6 + j]);
    const row = exact.map((v) => Math.round(v));
    const delta = Math.round(exact[0] + exact[1] + exact[2]) - (row[0] + row[1] + row[2]);
    if (delta !== 0) row[row.reduce((best, v, j) => (Math.abs(v) > Math.abs(row[best]) ? j : best), 0)] += delta;
    for (const v of row) if (!(v >= -32768 && v <= 32767)) fail('bad-edit', 'HLG: a look’s colour matrix does not fit once converted to Rec.2020');
    out.push(...row);
  }
  return out;
}

const int16s = (b: Uint8Array): number[] => Array.from(new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)));
const int16Bytes = (v: readonly number[]): Uint8Array => new Uint8Array(Int16Array.from(v).buffer);
const wordAt = (patch: Patch, address: number): number => new DataView(patch.readMapped(address, 4).buffer).getUint32(0, true);

/** The value of an ARM `mov rd, #imm` word (an 8-bit immediate rotated right by twice the 4-bit field). */
function movImm12(word: number): number {
  const rot = (word >>> 8) & 15;
  const imm = word & 255;
  return rot === 0 ? imm : ((imm >>> (2 * rot)) | (imm << (32 - 2 * rot))) >>> 0;
}
const movwValue = (w: number): number => ((w >>> 4) & 0xf000) | (w & 0xfff);

/**
 * A look table as the build leaves it, read through the accessor that indexes it (`mov r2,#stride`,
 * `movw r3`, `movt r3`; the camera's accessors compute `variant * stride + column`, `mla r0,r2,r0,r4`).
 * Added slots move the tables and raise the stride, which is why they are read here and not written down.
 */
export function lookTable(patch: Patch, sites: readonly [number, number, number]): { base: number; stride: number } {
  const [strideSite, lowSite, highSite] = sites;
  const stride = patch.word(strideSite);
  const low = patch.word(lowSite);
  const high = patch.word(highSite);
  if ((stride & 0xfffff000) >>> 0 !== 0xe3a02000 >>> 0) fail('unexpected-layout', 'HLG: a look table accessor is not as expected');
  if ((low & 0xfff0f000) >>> 0 !== 0xe3003000 >>> 0 || (high & 0xfff0f000) >>> 0 !== 0xe3403000 >>> 0) fail('unexpected-layout', 'HLG: a look table accessor is not as expected');
  const n = movImm12(stride);
  if (!(n >= 1 && n <= 255)) fail('unexpected-layout', 'HLG: a look table has an odd number of columns');
  return { base: ((movwValue(high) << 16) | movwValue(low)) >>> 0, stride: n };
}

export interface HlgLook {
  /** The camera's tone record. */
  record: number;
  /** Its colour matrix before and after the composition (Q13). */
  matrix: number[];
  composed: number[];
  /** Every table index (`variant * stride + column`) that holds this record. */
  indexes: number[];
  /** The first word of the gamma descriptors those entries have (null when they do not agree). */
  gammaWord: number | null;
}

/** Every distinct tone record in the table (all variants), with its matrix and the composed one. */
export function readLooks(patch: Patch): { looks: HlgLook[]; stride: number; base: number } {
  const { base, stride } = lookTable(patch, TONE_SITES);
  const gamma = lookTable(patch, GAMMA_SITES);
  if (gamma.stride !== stride) fail('unexpected-layout', 'HLG: the tone and gamma tables do not have the same shape');
  const byRecord = new Map<number, HlgLook>();
  const table = new DataView(patch.readMapped(base, VARIANTS * stride * 4).buffer);
  const descriptors = new DataView(patch.readMapped(gamma.base, VARIANTS * stride * 4).buffer);
  for (let i = 0; i < VARIANTS * stride; i++) {
    const record = table.getUint32(i * 4, true);
    const gammaWord = wordAt(patch, descriptors.getUint32(i * 4, true));
    const seen = byRecord.get(record);
    if (seen) {
      seen.indexes.push(i);
      if (seen.gammaWord !== gammaWord) seen.gammaWord = null;
      continue;
    }
    const matrix = int16s(patch.readMapped(wordAt(patch, record + 4), MATRIX_BYTES));
    byRecord.set(record, { record, matrix, composed: composeLookMatrix(matrix), indexes: [i], gammaWord });
  }
  return { looks: [...byRecord.values()], stride, base };
}

/** The first word of the gamma descriptors most looks have (the common one; see DEC-HLG-REDESIGN-006). */
export function commonGammaWord(looks: readonly HlgLook[]): number {
  const count = new Map<number, number>();
  for (const l of looks) if (l.gammaWord !== null) count.set(l.gammaWord, (count.get(l.gammaWord) ?? 0) + l.indexes.length);
  const best = [...count.entries()].sort((a, b) => b[1] - a[1]);
  if (best.length === 0 || (best.length > 1 && best[0][1] === best[1][1])) fail('unexpected-layout', 'HLG: no common first word of the gamma descriptors');
  return best[0][0];
}

export interface HlgInstalled {
  /** Looks (distinct tone records) with an HLG record, and those left as the camera makes them (a gamma descriptor with another first word). */
  looks: number;
  skipped: HlgLook[];
  matrices: number;
  /** Bytes appended: data (curve, descriptor, matrices, records, pairs, ICC profile) and code (stub, hook). */
  dataBytes: number;
  codeBytes: number;
  stub: number;
  hook: number;
  descriptor: number;
  table: number;
}

/**
 * Install the HLG still pipeline and the APP2 hook. After the additions that change the look tables
 * (added slots; presets are in the image already). Two words of the camera's code change.
 */
export function installHlgPhoto(patch: Patch): HlgInstalled {
  // The look path: [r4,#8] has just been set, r6/sl are the arguments of the accessors, r5 is `this`.
  expectWord(patch, LOOK_PATH_SITE, branchWord(LOOK_PATH_SITE, GAMMA_ACCESSOR, 14, true));
  expectWord(patch, LOOK_PATH_SITE - 4, 0xe1a00006); // mov r0, r6
  expectWord(patch, LOOK_PATH_SITE + 4, 0xe51b3034); // ldr r3, [fp, #-0x34]
  expectWord(patch, LOOK_PATH_SITE + 8, 0xe5840014); // str r0, [r4, #0x14]
  expectWord(patch, LOOK_PATH_SITE - 0x2c, 0xe5840008); // str r0, [r4, #8] (the tone record)
  expectWord(patch, GAMMA_ACCESSOR, 0xe1a0c00d); // mov ip, sp
  expectWord(patch, HOOK_SITE, 0xe24bd014); // sub sp, fp, #0x14
  expectWord(patch, HOOK_SITE + 4, 0xe89da830); // ldm sp, {r4, r5, fp, sp, pc}
  expectWord(patch, SETUP_APP_N_INFO, 0xe1a0c00d); // mov ip, sp
  expectWord(patch, WRITE_RETURN - 4, branchWord(WRITE_RETURN - 4, SETUP_APP_N_INFO, 14, true)); // the write call
  // ImageTuningStill's vtable: its slot 7 is the function that calls the tone selector.
  expectWord(patch, STILL_VTABLE + 4 * 7, STILL_SLOT7);
  expectWord(patch, STILL_TONE_CALL, branchWord(STILL_TONE_CALL, TONE_SELECTOR, 14, true));

  const start = patch.length;
  const all = readLooks(patch).looks;
  const shared = commonGammaWord(all);
  const looks = all.filter((l) => l.gammaWord === shared);
  const skipped = all.filter((l) => l.gammaWord !== shared);
  const curve = patch.append(HLG_CURVE, 256);
  const descriptor = patch.append(u32le([shared, 1, curve, curve, curve]), 4);
  // One matrix per distinct composed matrix, one record per camera record.
  const matrices = new Map<string, number>();
  const pairs: number[] = [];
  for (const look of looks) {
    const key = look.composed.join(',');
    let at = matrices.get(key);
    if (at === undefined) {
      at = patch.append(int16Bytes(look.composed), 4);
      matrices.set(key, at);
    }
    const copy = new Uint8Array(patch.readMapped(look.record, RECORD_BYTES));
    new DataView(copy.buffer).setUint32(4, at, true);
    pairs.push(look.record, patch.append(copy, 4));
  }
  const table = patch.append(u32le([...pairs, 0, 0]), 4);
  const app2 = patch.append(HLG_APP2_DATA, 4);
  if (HLG_APP2_DATA.length !== APP2_WORDS * 4) fail('internal', 'HLG: APP2 data length');
  const dataEnd = patch.length;

  const lo = (v: number): number => v & 0xffff;
  const hi = (v: number): number => v >>> 16;
  // Only an ImageTuningStill sets or clears the flag. r4 is the tuning block, r5 `this`; r1..r3 and ip are free here.
  const stub = patch.append((at) => assembleWords(
    `push {r4, lr}
     bl #${GAMMA_ACCESSOR}
     movw r1, #${lo(STILL_VTABLE)}; movt r1, #${hi(STILL_VTABLE)}
     ldr r2, [r5]; cmp r2, r1; bne done
     movw r3, #${lo(HLG_FLAG)}; movt r3, #${hi(HLG_FLAG)}
     mov r2, #0; strb r2, [r3]
     movw r1, #${lo(HDR_SWITCH_BYTE)}; movt r1, #${hi(HDR_SWITCH_BYTE)}
     ldrb r1, [r1]; cmp r1, #${HLG_VALUE}; bne done
     ldr r1, [r4, #8]
     movw r2, #${lo(table)}; movt r2, #${hi(table)}
     find: ldr ip, [r2]; cmp ip, #0; beq done
     cmp ip, r1; addne r2, r2, #8; bne find
     ldr ip, [r2, #4]; str ip, [r4, #8]
     movw r0, #${lo(descriptor)}; movt r0, #${hi(descriptor)}
     mov r2, #1; strb r2, [r3]
     done: pop {r4, pc}`, at), 16);
  patch.setWord(LOOK_PATH_SITE, branchWord(LOOK_PATH_SITE, stub, 14, true), 'HLG photo: the look path swaps in the look\'s HLG matrix and the HLG curve');

  // r0 (the result of SetupAppNInfo) stays as it is; r5 is the copy's destination (the epilogue restores it).
  const hook = patch.append((at) => assembleWords(
    `cmp r0, #0; beq out
     movw r1, #${lo(HLG_FLAG)}; movt r1, #${hi(HLG_FLAG)}; ldrb r1, [r1]; cmp r1, #1; bne out
     ldr r1, [fp, #-4]; movw r2, #${lo(WRITE_RETURN)}; movt r2, #${hi(WRITE_RETURN)}; cmp r1, r2; bne out
     ldr r2, [r4, #0x50]; add r2, r2, #${APP2_EXTENT}; ldr r3, [r4, #0x1c]; cmp r2, r3; bhi out
     ldr r2, [r4, #0x18]; ldr r3, [r4, #0x48]; add r3, r2, r3
     ldr r1, [r4, #0x4c]; sub r1, r1, #2; str r1, [r4, #0x4c]
     mov ip, r1, lsr #8; strb ip, [r3, #2]; strb r1, [r3, #3]
     ldr r1, [r4, #0x50]; add r3, r2, r1
     mov r1, #0xff; strb r1, [r3]; mov r1, #0xe2; strb r1, [r3, #1]
     mov r1, #${APP2_EXTENT >> 8}; strb r1, [r3, #2]; mov r1, #${APP2_EXTENT & 255}; strb r1, [r3, #3]
     movw r1, #${lo(app2)}; movt r1, #${hi(app2)}
     add r5, r3, #4; mov r2, #${APP2_WORDS}
     copy: ldr ip, [r1]; add r1, r1, #4; str ip, [r5]; add r5, r5, #4; subs r2, r2, #1; bne copy
     ldr r1, [r4, #0x50]; add r1, r1, #${APP2_EXTENT}; str r1, [r4, #0x50]
     out: sub sp, fp, #0x14`, at).concat([0xe89da830]), 16); // ldm sp, {r4, r5, fp, sp, pc}: the camera's epilogue, which the assembler has no form for
  patch.setWord(HOOK_SITE, branchWord(HOOK_SITE, hook), 'HLG photo: APP2 ICC profile (CICP HLG) for a still the pipeline made HLG');
  return { looks: looks.length, skipped, matrices: matrices.size, dataBytes: dataEnd - start, codeBytes: patch.length - dataEnd, stub, hook, descriptor, table };
}

/** Whether a build has the HLG photo mode (the look path's accessor call is a stub). */
export function hlgPhotoInstalled(patch: Patch): boolean {
  return patch.word(LOOK_PATH_SITE) !== branchWord(LOOK_PATH_SITE, GAMMA_ACCESSOR, 14, true);
}
