# SPDX-License-Identifier: GPL-2.0-only
"""Emulator check of the HLG photo mode in a built firmware (core/src/fw/gr4v120/aspect/hlg.ts, datestamp-menu.ts).

    python3 tools/gr4v120/hlg/check.py BUILT.bin.rtos OFFICIAL.rtos

BUILT.bin.rtos is the decoded RTOS section of a build with `hdrGainMap` and `hlgPhoto` (tools/testfw/build.ts writes it next
to the built file), OFFICIAL.rtos the official one. The camera's code runs in the emulator; only the project-type lookup and the
list's item setter are replaced:

 1. The look path (0x5393AFA0, `bl stub` in the build): for each of the three variants and 38 columns, with the object an
    ImageTuningStill, the setting HLG and the camera's tone record already in [block + 8]: the camera's own accessor runs, then the
    stub. The record becomes the look's HLG record (its matrix M(709 to 2020) x the look's matrix, every other word the camera's),
    the gamma descriptor the HLG one, the flag 1; for Solarized (columns 35..37, a gamma parameter block of its own) nothing
    changes and the flag is 0.
 2. The production sequence: a still developed with HLG, then live-view frames (the same code, an ImageTuningLiveview) that
    must leave record, descriptor and flag alone, then the write of the file (the APP2 hook); the setting changed to Gain map and
    Off; a still after that clears the flag and the next write has no APP2.
 3. The APP2 hook (SetupAppNInfo's epilogue): the profile is written after APP7, the end moves by 0x240, r0 comes back as it went
    in (the APP7 overflow error 0 too); a rewrite of the file (the other caller of SetupAppNInfo) and a header that would not fit
    the buffer are left alone.
 4. The HDR list: Off / Gain map / HLG drawn with the camera's icons and the texts 2 / 1022 / 1023, set writes 1 / 0 / 2, "is
    current" follows it for the bytes 0, 1 and 2.
 5. The settings guard keeps 0, 1 and 2 in the switch byte and makes anything above 2 a 0.

@decision DEC-HLG-REDESIGN-007
@title The HLG stub and hook are checked by running the camera's code, not by reading their words
@status accepted
@rationale The unit tests decode the words, but only the emulator shows the sequence that matters in production: a labelled still,
  then unlabelled live-view frames that run the same function, then the write. A flag that live view could clear (the first
  draft's stub did) passes every decode test and fails here. The tables are read through the camera's own accessor, so the
  check does not depend on how the module found them.
"""
import struct
import sys

import numpy as np
from unicorn import Uc, UC_ARCH_ARM, UC_MODE_ARM, UC_HOOK_CODE
from unicorn.arm_const import (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R4, UC_ARM_REG_R5,
                               UC_ARM_REG_R6, UC_ARM_REG_R10, UC_ARM_REG_R11, UC_ARM_REG_SP, UC_ARM_REG_LR, UC_ARM_REG_PC)

BASE = 0x53000000
RAM_SOURCE, RAM_DESTINATION, RAM_LENGTH = 0x543B3100, 0x55000000, 0x58500
LOOK_SITE = 0x5393AFA0            # `bl accessor` of the look path's last accessor (the gamma descriptor)
TONE_STRIDE_SITE = 0x5394DFB0     # `mov r2, #stride` of the tone record accessor
VARIANT = 0x5394DCC4              # the ImageTuning project type: 0..2
STILL_VTABLE = 0x5407AC90
LIVEVIEW_VTABLE = 0x5407AD28
HOOK_SITE = 0x53832B60            # SetupAppNInfo's epilogue
WRITE_RETURN = 0x53832C54         # return address of the first-time write
REWRITE_RETURN = 0x53832EA4       # return address of the rewrite
T_REC, T_GAM = 0x55054800, 0x55054158
SETTINGS = 0x550832A8
SWITCH = SETTINGS + 4 + 0x10A     # the HDR setting: 0 Gain map, 1 Off, 2 HLG
FLAG = 0x55839044 + 2             # a byte of the sbrk arena
LIST_SET_ITEM = 0x5359E1BC        # (list item r0, icon r1, text r2): what the list's draw ends in
GUARD_SWITCH = 0x10E              # in the settings object (CURRENT() + 4 + 0x10A)
ICON_OFF, ICON_ON, TEXT_OFF, TEXT_GAIN, TEXT_HLG = 329, 330, 2, 1022, 1023
STACK, STACK_TOP = 0x5E000000, 0x5E100000
DATA = 0x5A000000
SENTINEL = BASE                   # where a called function returns to (the start of the image, never run)

failures = []
done = 0


def check(cond, what):
    global done
    done += 1
    if not cond:
        failures.append(what)
        print('FAIL', what)


class Emu:
    def __init__(self, rtos):
        uc = self.uc = Uc(UC_ARCH_ARM, UC_MODE_ARM)
        uc.mem_map(BASE, 0x03000000)                       # image and RAM up to 0x56000000
        uc.mem_map(STACK, 0x00100000)
        uc.mem_map(DATA, 0x00400000)
        uc.mem_write(BASE, rtos)
        uc.mem_write(RAM_DESTINATION, bytes(rtos[RAM_SOURCE - BASE:RAM_SOURCE - BASE + RAM_LENGTH]))
        self.variant = 0
        self.items = []
        uc.hook_add(UC_HOOK_CODE, self._variant, begin=VARIANT, end=VARIANT)
        uc.hook_add(UC_HOOK_CODE, self._set_item, begin=LIST_SET_ITEM, end=LIST_SET_ITEM)

    def _variant(self, uc, addr, size, user):          # the project type: 0..2
        uc.reg_write(UC_ARM_REG_R0, self.variant)
        uc.reg_write(UC_ARM_REG_PC, uc.reg_read(UC_ARM_REG_LR))

    def _set_item(self, uc, addr, size, user):
        self.items.append((uc.reg_read(UC_ARM_REG_R0), uc.reg_read(UC_ARM_REG_R1), uc.reg_read(UC_ARM_REG_R2)))
        uc.reg_write(UC_ARM_REG_PC, uc.reg_read(UC_ARM_REG_LR))

    def w(self, addr):
        return struct.unpack('<I', self.uc.mem_read(addr, 4))[0]

    def put(self, addr, value, size=4):
        self.uc.mem_write(addr, value.to_bytes(size, 'little'))

    def byte(self, addr):
        return self.uc.mem_read(addr, 1)[0]

    def run(self, start, stop, regs):
        uc = self.uc
        for r in range(0, 13):
            uc.reg_write(UC_ARM_REG_R0 + r, 0)
        uc.reg_write(UC_ARM_REG_SP, STACK_TOP - 0x1000)
        for r, v in regs.items():
            uc.reg_write(r, v)
        uc.emu_start(start, stop, count=100000)

    def call(self, function, regs=None):
        self.run(function, SENTINEL, {UC_ARM_REG_LR: SENTINEL, **(regs or {})})
        return self.uc.reg_read(UC_ARM_REG_R0)


def matrix_of(emu, record):
    """The nine Q13 coefficients a tone record points at (its word 1)."""
    return np.array(struct.unpack('<9h', emu.uc.mem_read(emu.w(record + 4), 18)), dtype=np.int64).reshape(3, 3)


M_709_TO_2020 = np.array([[0.6274039, 0.329283, 0.0433131], [0.0690973, 0.9195404, 0.0113623], [0.0163914, 0.0880133, 0.8955953]])


def look_path(emu, variant, column, vptr, setting, flag=0):
    """Run the look path from the (patched) accessor call; return the record and descriptor the camera had, the ones it ends with, the flag."""
    stride = emu.w(TONE_STRIDE_SITE) & 0xff
    index = variant * stride + column
    record = emu.w(T_REC + 4 * index)
    camera_descriptor = emu.w(T_GAM + 4 * index)
    obj, block, frame = DATA + 0x100, DATA + 0x200, STACK_TOP - 0x400
    emu.variant = variant
    emu.put(obj, vptr)
    emu.put(SWITCH, setting, 1)
    emu.put(FLAG, flag, 1)
    emu.put(block + 8, record)
    emu.put(block + 0x14, 0)
    emu.put(frame - 0x34, 1)
    # the three instructions after the call run too: ldr r3,[fp,#-0x34]; str r0,[r4,#0x14]
    emu.run(LOOK_SITE, LOOK_SITE + 12, {UC_ARM_REG_R0: 0x1234, UC_ARM_REG_R1: column, UC_ARM_REG_R4: block, UC_ARM_REG_R5: obj, UC_ARM_REG_R6: 0x1234, UC_ARM_REG_R10: column, UC_ARM_REG_R11: frame})
    return record, camera_descriptor, emu.w(block + 8), emu.w(block + 0x14), emu.byte(FLAG)


def write_file(emu, flag_value, ret, r0=1, size=0x20000, app7=0x2000):
    """Run SetupAppNInfo's epilogue (the build's hook) with a writer whose APP7 segment is at offset 0x20."""
    r4, buf, frame = DATA + 0x300000, DATA + 0x100000, STACK_TOP - 0x800
    off = 0x20
    emu.uc.mem_write(buf, b'\xff' * size)
    emu.uc.mem_write(buf + off, b'\xff\xe7' + app7.to_bytes(2, 'big'))
    emu.put(r4 + 0x18, buf); emu.put(r4 + 0x1c, size); emu.put(r4 + 0x48, off); emu.put(r4 + 0x4c, app7); emu.put(r4 + 0x50, off + app7)
    emu.put(FLAG, flag_value, 1)
    # the frame SetupAppNInfo built (push {r4, r5, fp, ip, lr, pc}, fp at the pc slot): r4, r5, fp, sp, lr
    emu.put(frame - 0x14, r4); emu.put(frame - 0x10, 0x5151); emu.put(frame - 0x0c, 0x6161); emu.put(frame - 8, STACK_TOP - 0x100); emu.put(frame - 4, ret)
    emu.run(HOOK_SITE, ret, {UC_ARM_REG_R0: r0, UC_ARM_REG_R4: r4, UC_ARM_REG_R5: 0x5151, UC_ARM_REG_R11: frame})
    uc = emu.uc
    return dict(r0=uc.reg_read(UC_ARM_REG_R0), r4=uc.reg_read(UC_ARM_REG_R4), r5=uc.reg_read(UC_ARM_REG_R5), fp=uc.reg_read(UC_ARM_REG_R11),
                end=emu.w(r4 + 0x50), app7=emu.w(r4 + 0x4c), mem=bytes(uc.mem_read(buf, size)), writer=r4)


def check_look_path(emu):
    stride = emu.w(TONE_STRIDE_SITE) & 0xff
    check(stride == 38, f'stride {stride}')
    descriptors = set()
    swapped = 0
    for variant in range(3):
        for column in range(stride):
            record, cam_desc, new_record, new_desc, flag = look_path(emu, variant, column, STILL_VTABLE, 2)
            tag = f'variant {variant} column {column}'
            if 35 <= column <= 37:
                check((new_record, new_desc, flag) == (record, cam_desc, 0), f'{tag}: Solarized is left as the camera makes it')
                continue
            check(new_record != record and new_desc != cam_desc and flag == 1, f'{tag}: swapped, flagged')
            old, new = matrix_of(emu, record), matrix_of(emu, new_record)
            exact = M_709_TO_2020 @ old
            check(np.abs(new - exact).max() <= 1.0, f'{tag}: matrix is M(709->2020) x the look\'s ({np.abs(new - exact).max():.2f})')
            check([int(x) for x in new.sum(axis=1)] == [int(round(x)) for x in exact.sum(axis=1)], f'{tag}: rows keep their sum')
            ow = [emu.w(record + 4 * i) for i in range(21)]
            nw = [emu.w(new_record + 4 * i) for i in range(21)]
            check(all(ow[i] == nw[i] for i in range(21) if i != 1), f'{tag}: only the matrix pointer of the record changes')
            descriptors.add(new_desc)
            swapped += 1
    check(swapped == 3 * 35, f'{swapped} swapped')
    check(len(descriptors) == 1, 'one HLG descriptor')
    d = descriptors.pop()
    words = [emu.w(d + 4 * i) for i in range(5)]
    check(words[0] == emu.w(emu.w(T_GAM)) and words[1] == 1 and words[2] == words[3] == words[4], 'the HLG descriptor: shared word, curves on, one curve three times')
    curve = struct.unpack('<256H', emu.uc.mem_read(words[2], 512))
    check(curve[0] == 0 and curve[255] == 16214 and all(curve[i] >= curve[i - 1] for i in range(1, 256)), 'the HLG curve is 256 monotonic 14-bit points ending at 16214')
    # a record the table does not know (a path of the tone selector that ignores the look) is left alone, the flag cleared
    block, obj, frame = DATA + 0x200, DATA + 0x100, STACK_TOP - 0x400
    emu.put(obj, STILL_VTABLE); emu.put(SWITCH, 2, 1); emu.put(block + 8, 0x5A012340); emu.put(frame - 0x34, 1); emu.put(FLAG, 1, 1)
    emu.run(LOOK_SITE, LOOK_SITE + 12, {UC_ARM_REG_R1: 11, UC_ARM_REG_R4: block, UC_ARM_REG_R5: obj, UC_ARM_REG_R10: 11, UC_ARM_REG_R11: frame})
    check(emu.w(block + 8) == 0x5A012340 and emu.byte(FLAG) == 0, 'an unknown record stays, the flag is cleared')
    for setting in (0, 1):
        record, cam_desc, new_record, new_desc, flag = look_path(emu, 0, 11, STILL_VTABLE, setting, flag=1)
        check((new_record, new_desc, flag) == (record, cam_desc, 0), f'setting {setting}: the camera\'s look, flag cleared')


def check_sequence(emu):
    """Production: a labelled still, then the unlabelled live-view frames, then the write; then the setting changes."""
    tagged = lambda s: s['end'] == 0x2020 + 0x240
    record, cam_desc, new_record, new_desc, flag = look_path(emu, 0, 11, STILL_VTABLE, 2, flag=0)
    check(flag == 1 and new_record != record, 'sequence 1: HLG still developed, flag 1')
    for i in range(5):
        r, d, nr, nd, f = look_path(emu, i % 3, 11 + i, LIVEVIEW_VTABLE, 2, flag=1)
        check((nr, nd, f) == (r, d, 1), f'sequence 2: live-view frame {i} left alone, flag still 1')
    check(tagged(write_file(emu, emu.byte(FLAG), WRITE_RETURN)), 'sequence 3: the file written after the live-view frames carries the profile')
    r, d, nr, nd, f = look_path(emu, 0, 11, STILL_VTABLE, 0, flag=1)
    check((nr, nd, f) == (r, d, 0), 'sequence 4: gain map: the next still is the camera\'s, flag cleared')
    check(not tagged(write_file(emu, emu.byte(FLAG), WRITE_RETURN)), 'sequence 5: and its file has no profile')
    r, d, nr, nd, f = look_path(emu, 2, 36, STILL_VTABLE, 2, flag=1)
    check((nr, nd, f) == (r, d, 0), 'sequence 6: HLG on a Solarized still: not swapped, not flagged')
    check(not tagged(write_file(emu, emu.byte(FLAG), WRITE_RETURN)), 'sequence 7: and its file has no profile')
    for setting in (0, 1):
        r, d, nr, nd, f = look_path(emu, 1, 5, STILL_VTABLE, setting, flag=1)
        check((nr, nd, f) == (r, d, 0), f'sequence 8: setting {setting}, the flag is cleared by a still')


def check_hook(emu, icc):
    app7, off = 0x2000, 0x20
    end = off + app7
    s = write_file(emu, 1, WRITE_RETURN)
    mem = s['mem']
    check(s['r0'] == 1 and s['r4'] == s['writer'] and s['r5'] == 0x5151 and s['fp'] == 0x6161, 'hook: r0 kept, r4 / r5 / fp restored by the epilogue')
    check(s['app7'] == app7 - 2 and mem[off + 2:off + 4] == (app7 - 2).to_bytes(2, 'big'), 'hook: APP7 length cut by two, in the file too')
    check(mem[end:end + 4] == b'\xff\xe2\x02\x40', 'hook: APP2 marker and length 0x240')
    check(mem[end + 4:end + 18] == b'ICC_PROFILE\0\x01\x01', 'hook: ICC_PROFILE header, sequence 1 of 1')
    check(mem[end + 18:end + 18 + 532] == icc, 'hook: the 532-byte profile')
    check(mem[end + 550:end + 552] == b'\0\0' and mem[end + 552:end + 0x240] == b'\xff' * (0x240 - 552), 'hook: padding as the camera fills it')
    check(s['end'] == end + 0x240, 'hook: the end of the header moves by 0x240')
    check(mem[end + 0x240:end + 0x250] == b'\xff' * 16, 'hook: nothing written beyond')
    check(icc[36:40] == b'acsp' and icc[12:16] == b'mntr', 'hook: the profile is a display profile')
    base = write_file(emu, 0, WRITE_RETURN)
    check(base['end'] == end and base['mem'][end:end + 4] == b'\xff\xff\xff\xff' and base['app7'] == app7 and base['r0'] == 1, 'hook: flag 0: nothing is written, nothing moves, r0 kept')
    rew = write_file(emu, 1, REWRITE_RETURN)
    check(rew['end'] == end and rew['mem'][end:end + 4] == b'\xff\xff\xff\xff' and rew['app7'] == app7, 'hook: a rewrite of a file is not tagged')
    err = write_file(emu, 1, WRITE_RETURN, r0=0)
    check(err['r0'] == 0 and err['end'] == end and err['mem'][end:end + 4] == b'\xff\xff\xff\xff', 'hook: the APP7 overflow error (r0 = 0) goes on, nothing is written')
    small = write_file(emu, 1, WRITE_RETURN, size=end + 0x200)
    check(small['r0'] == 1 and small['end'] == end and small['app7'] == app7, 'hook: a header that would not fit the buffer is left alone')
    exact = write_file(emu, 1, WRITE_RETURN, size=end + 0x240)
    check(exact['end'] == end + 0x240, 'hook: a header that exactly fits is written')


def check_list(emu, img, official_length):
    # the count function `mov r0,#3; bx lr` of the HLG list, in the appended area; the record that points at it
    at = img.find(struct.pack('<II', 0xe3a00003, 0xe12fff1e), official_length)
    check(at > 0, 'the three-value list is in the build')
    if at < 0:
        return
    record = img.find(struct.pack('<I', BASE + at), official_length) - 0x0c
    count, draw, setf, current = (emu.w(BASE + record + o) for o in (0x0c, 0x14, 0x24, 0x2c))
    check(emu.call(count) == 3, 'the list has three values')
    for i, (icon, text) in enumerate([(ICON_OFF, TEXT_OFF), (ICON_ON, TEXT_GAIN), (ICON_ON, TEXT_HLG)]):
        emu.items.clear()
        emu.call(draw, {UC_ARM_REG_R0: 0x7777, UC_ARM_REG_R1: 0x1111, UC_ARM_REG_R2: i})
        check(emu.items == [(0x1111, icon, text)], f'list value {i} is drawn with icon {icon} and text {text}: {emu.items}')
    emu.items.clear()
    emu.call(draw, {UC_ARM_REG_R0: 0x7777, UC_ARM_REG_R1: 0x1111, UC_ARM_REG_R2: 3})
    check(emu.items == [], 'list value 3 draws nothing')
    for i, byte in ((0, 1), (1, 0), (2, 2)):
        emu.put(SWITCH, 0x55, 1)
        emu.call(setf, {UC_ARM_REG_R0: 0x7777, UC_ARM_REG_R1: i})
        check(emu.byte(SWITCH) == byte, f'list value {i} sets the byte {byte}')
    emu.put(SWITCH, 0x55, 1)
    emu.call(setf, {UC_ARM_REG_R0: 0x7777, UC_ARM_REG_R1: 3})
    check(emu.byte(SWITCH) == 0x55, 'list value 3 sets nothing')
    for byte, index in ((0, 1), (1, 0), (2, 2)):
        for i in range(3):
            emu.put(SWITCH, byte, 1)
            got = emu.call(current, {UC_ARM_REG_R0: 0x7777, UC_ARM_REG_R1: i})
            check(got == (1 if i == index else 0), f'byte {byte}: list value {i} is {"" if i == index else "not "}current')


def check_guard(emu, img):
    """The guard's fix (settings load / save / user-mode recall) keeps 0..2 in the switch byte."""
    ldrb, cmp2 = 0xe5d02000 | GUARD_SWITCH, 0xe3520002
    found, pos = [], 0x1300000
    while True:
        pos = img.find(struct.pack('<I', ldrb), pos)
        if pos < 0:
            break
        if struct.unpack('<I', img[pos + 4:pos + 8])[0] == cmp2:
            found.append(BASE + pos)
        pos += 4
    check(len(found) >= 1, f'the guard compares the switch byte with 2 ({len(found)} places)')
    for fix in found:
        for byte, want in ((0, 0), (1, 1), (2, 2), (3, 0), (255, 0)):
            obj = DATA + 0x1000
            emu.put(obj + GUARD_SWITCH, byte, 1)
            emu.run(fix, fix + 16, {UC_ARM_REG_R0: obj})
            check(emu.byte(obj + GUARD_SWITCH) == want, f'guard: {byte} becomes {want}')


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    img = open(sys.argv[1], 'rb').read()
    official = open(sys.argv[2], 'rb').read()
    emu = Emu(img)
    pos = img.find(b'ICC_PROFILE\0\x01\x01', len(official))
    check(pos > 0, 'the profile is in the build')
    icc = img[pos + 14:pos + 14 + 532]
    check_look_path(emu)
    check_sequence(emu)
    check_hook(emu, icc)
    check_list(emu, img, len(official))
    check_guard(emu, img)
    print(f'{done} checks, {len(failures)} failed')
    sys.exit(1 if failures else 0)


if __name__ == '__main__':
    main()
