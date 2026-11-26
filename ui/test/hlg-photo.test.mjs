// SPDX-License-Identifier: GPL-2.0-only
// @mock-exempt: engine worker, host bridge, pixels and preview are external boundaries (same pattern as look-order-mono.test.mjs)
// HLG photos in the app's store (GR IV 1.20 / 1.21): offered only when the firmware has it, tied to the HDR gain map (they are the
// HDR line's first and third values), kept in the project, named in the summary and the copies' lines.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  files: new Map(),
  engine: { open: vi.fn(), reset: vi.fn(), ratio: vi.fn(), heartbeat: vi.fn() },
  host: {
    available: true, info: { token: 't', kind: 'test', version: '9.9.9', os: 'linux' }, sep: '/', join: (...p) => p.join('/'),
    storeGet: vi.fn(), storeSet: vi.fn(), storeDel: vi.fn(), storeList: vi.fn(), volumes: vi.fn(), sidecar: vi.fn(),
  },
}));
vi.mock('../src/engine', () => ({ engine: mocks.engine, EngineError: class extends Error {} }));
vi.mock('../src/host', () => ({ host: mocks.host, HostError: class extends Error {}, sha256Hex: async () => 'h', isAndroid: false, isMobile: false }));
vi.mock('../src/pixels', () => ({
  ensureIconFont: vi.fn(),
  loadBitmap: vi.fn(async () => ({ close: () => {} })),
  workingCopy: vi.fn(async () => ({ blob: new Blob(['x']), width: 8, height: 8 })),
  defaultCrop: (w, h) => ({ x: 0, y: 0, w, h }),
  cropToRgb: vi.fn(),
}));
vi.mock('../src/preview', () => ({ decodePreview: vi.fn() }));

const enc = (s) => new TextEncoder().encode(s);
let store, i18n;
beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks(); vi.useFakeTimers();
  mocks.files.clear();
  mocks.host.available = true;
  mocks.host.storeGet.mockImplementation(async (k) => mocks.files.get(k) ?? null);
  mocks.host.storeSet.mockImplementation(async (k, d) => { mocks.files.set(k, typeof d === 'string' ? enc(d) : d); });
  mocks.host.storeDel.mockImplementation(async (k) => { mocks.files.delete(k); });
  mocks.host.storeList.mockImplementation(async () => [...mocks.files].map(([key, v]) => ({ key, size: v.length })));
  mocks.host.volumes.mockResolvedValue([]); mocks.host.sidecar.mockResolvedValue(null);
  mocks.engine.heartbeat.mockResolvedValue(true);
  vi.stubGlobal('document', { hidden: true });
  vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
  store = await import('../src/store');
  i18n = await import('../src/i18n');
  await store.init();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
}, 60000);
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const camera = (features) => store.set({ model: 'STANDARD', info: { family: 'gr4', features, looks: { factory: [11], extraFirst: 31, monoOnly: [] }, slots: [] } });

describe('HLG photos in the store', () => {
  it('is not offered, and cannot be turned on, by a firmware without it (GR IV 1.11)', () => {
    camera({ hdrGainMap: true });
    store.setHlgPhoto(true);
    expect(store.getState().hlgPhoto).toBe(false);
    expect(store.hlgPhotoOn()).toBe(false);
  });
  it('turns the HDR gain map on with it, and goes off with it', () => {
    camera({ hdrGainMap: true, hlgPhoto: true });
    expect(store.getState().hdr).toBe(false);
    store.setHlgPhoto(true);
    expect(store.getState()).toMatchObject({ hlgPhoto: true, hdr: true });
    expect(store.hlgPhotoOn()).toBe(true);
    store.setHdr(false);
    expect(store.getState()).toMatchObject({ hlgPhoto: false, hdr: false });
    expect(store.hlgPhotoOn()).toBe(false);
    store.setHdr(true);
    expect(store.getState().hlgPhoto).toBe(false);
    store.setHlgPhoto(true);
    store.setHlgPhoto(false);
    expect(store.getState()).toMatchObject({ hlgPhoto: false, hdr: true });
  });
  it('counts as an add-on, and reads "on" only while the firmware offers it', () => {
    camera({ hdrGainMap: true, hlgPhoto: true });
    store.setHlgPhoto(true);
    expect(store.extrasOn()).toBe(true);
    camera({ hdrGainMap: true });
    expect(store.hlgPhotoOn()).toBe(false);
  });
  it('is saved with the project', async () => {
    camera({ hdrGainMap: true, hlgPhoto: true });
    store.setHlgPhoto(true);
    await store.saveProject();
    const saved = [...mocks.files.values()].map((v) => new TextDecoder().decode(v)).filter((t) => t.includes('"hlgPhoto":true'));
    expect(saved.length).toBeGreaterThan(0);
  });
  it('has its texts in all seven languages', () => {
    for (const [lang, d] of Object.entries(i18n.DICTS)) for (const k of ['navHlg', 'hlgSub', 'hlgLine']) {
      expect(d[k], `${lang} ${k}`).toBeTruthy();
      expect(d[k], `${lang} ${k}`).not.toMatch(/[–—]/);
    }
    expect(Object.keys(i18n.DICTS).length).toBe(7);
  });
});
