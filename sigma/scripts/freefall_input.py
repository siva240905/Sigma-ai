"""Win32 SendInput desktop executor inspired by walidboulanouar/freefall.

Zero external dependencies (ctypes only), per-monitor DPI aware, marks injected
input with Freefall's OUR_TAG = 0x05C7D1FE.
"""

import ctypes
import ctypes.wintypes as wt
import json
import math
import os
import random
import sys
import time

OUR_TAG = 0x05C7D1FE

INPUT_MOUSE = 0
INPUT_KEYBOARD = 1

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_HWHEEL = 0x1000
MOUSEEVENTF_ABSOLUTE = 0x8000
MOUSEEVENTF_VIRTUALDESK = 0x4000

KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79

SW_SHOW = 5
SW_RESTORE = 9
SW_SHOWNA = 8
HWND_TOPMOST = -1
HWND_NOTOPMOST = -2
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOACTIVATE = 0x0010
SWP_SHOWWINDOW = 0x0040

user32 = ctypes.WinDLL('user32', use_last_error=True)
kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002

kernel32.GlobalAlloc.argtypes = [wt.UINT, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = wt.HGLOBAL
kernel32.GlobalLock.argtypes = [wt.HGLOBAL]
kernel32.GlobalLock.restype = wt.LPVOID
kernel32.GlobalUnlock.argtypes = [wt.HGLOBAL]
kernel32.GlobalUnlock.restype = wt.BOOL
kernel32.GlobalFree.argtypes = [wt.HGLOBAL]
kernel32.GlobalFree.restype = wt.HGLOBAL

user32.OpenClipboard.argtypes = [wt.HWND]
user32.OpenClipboard.restype = wt.BOOL
user32.EmptyClipboard.argtypes = []
user32.EmptyClipboard.restype = wt.BOOL
user32.SetClipboardData.argtypes = [wt.UINT, wt.HANDLE]
user32.SetClipboardData.restype = wt.HANDLE
user32.CloseClipboard.argtypes = []
user32.CloseClipboard.restype = wt.BOOL
user32.SetWindowPos.argtypes = [wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.UINT]
user32.SetWindowPos.restype = wt.BOOL

try:
    set_ctx = getattr(user32, 'SetProcessDpiAwarenessContext', None)
    if not (set_ctx and set_ctx(ctypes.c_void_p(-4))):
        ctypes.WinDLL('shcore', use_last_error=True).SetProcessDpiAwareness(2)
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ('dx', wt.LONG),
        ('dy', wt.LONG),
        ('mouseData', wt.DWORD),
        ('dwFlags', wt.DWORD),
        ('time', wt.DWORD),
        ('dwExtraInfo', ctypes.c_size_t),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ('wVk', wt.WORD),
        ('wScan', wt.WORD),
        ('dwFlags', wt.DWORD),
        ('time', wt.DWORD),
        ('dwExtraInfo', ctypes.c_size_t),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ('uMsg', wt.DWORD),
        ('wParamL', wt.WORD),
        ('wParamH', wt.WORD),
    ]


class INPUT_UNION(ctypes.Union):
    _fields_ = [('mi', MOUSEINPUT), ('ki', KEYBDINPUT), ('hi', HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [('type', wt.DWORD), ('union', INPUT_UNION)]


VK_MAP = {
    'ctrl': 0x11, 'control': 0x11, 'lctrl': 0xA2, 'rctrl': 0xA3,
    'shift': 0x10, 'lshift': 0xA0, 'rshift': 0xA1,
    'alt': 0x12, 'option': 0x12, 'menu': 0x12,
    'win': 0x5B, 'cmd': 0x5B, 'super': 0x5B, 'meta': 0x5B,
    'enter': 0x0D, 'return': 0x0D,
    'esc': 0x1B, 'escape': 0x1B,
    'tab': 0x09, 'space': 0x20,
    'backspace': 0x08, 'bs': 0x08,
    'delete': 0x2E, 'del': 0x2E, 'insert': 0x2D,
    'home': 0x24, 'end': 0x23,
    'pageup': 0x21, 'pgup': 0x21, 'pagedown': 0x22, 'pgdn': 0x22,
    'left': 0x25, 'up': 0x26, 'right': 0x27, 'down': 0x28,
    'plus': 0xBB, '=': 0xBB, 'equal': 0xBB, 'equals': 0xBB,
    'minus': 0xBD, '-': 0xBD,
    '[': 0xDB, ']': 0xDD, '/': 0xBF, '.': 0xBE, ',': 0xBC,
    'f1': 0x70, 'f2': 0x71, 'f3': 0x72, 'f4': 0x73, 'f5': 0x74, 'f6': 0x75,
    'f7': 0x76, 'f8': 0x77, 'f9': 0x78, 'f10': 0x79, 'f11': 0x7A, 'f12': 0x7B,
}

EXTENDED_VKS = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B}


def send_inputs(inputs):
    if not inputs:
        return
    arr = (INPUT * len(inputs))(*inputs)
    user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))


def get_pointer():
    pt = wt.POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    return int(pt.x), int(pt.y)


def _send_abs_move(x, y):
    vx = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
    vy = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
    vw = max(1, user32.GetSystemMetrics(SM_CXVIRTUALSCREEN))
    vh = max(1, user32.GetSystemMetrics(SM_CYVIRTUALSCREEN))
    nx = int(round(((x - vx) * 65535.0) / max(1, vw - 1)))
    ny = int(round(((y - vy) * 65535.0) / max(1, vh - 1)))
    send_inputs([
        INPUT(
            type=INPUT_MOUSE,
            union=INPUT_UNION(
                mi=MOUSEINPUT(
                    dx=max(0, min(65535, nx)),
                    dy=max(0, min(65535, ny)),
                    mouseData=0,
                    dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    time=0,
                    dwExtraInfo=OUR_TAG,
                )
            ),
        )
    ])


def move_mouse(x, y, human=True):
    tx, ty = int(x), int(y)
    if not human:
        _send_abs_move(tx, ty)
        time.sleep(0.03)
        return

    sx, sy = get_pointer()
    dx, dy = tx - sx, ty - sy
    dist = math.hypot(dx, dy)
    if dist < 4:
        _send_abs_move(tx, ty)
        time.sleep(0.03)
        return

    # Jiwa human-like minimum-jerk curved pointer path with snappy arc
    dur_ms = min(320.0, max(140.0, 120.0 + 40.0 * math.log2(1.0 + dist / 24.0)))
    bend = (-1 if random.random() < 0.5 else 1) * min(85.0, max(16.0, dist * (0.08 + random.random() * 0.06)))
    steps = max(12, min(22, int(round(dur_ms / 15.0))))
    cx = (sx + tx) / 2.0 - (dy / dist) * bend
    cy = (sy + ty) / 2.0 + (dx / dist) * bend
    phase = random.random() * math.pi * 2.0
    tremor = min(1.2, dist / 280.0)
    step_sleep = (dur_ms / 1000.0) / steps

    for i in range(1, steps + 1):
        t = i / float(steps)
        u = t * t * t * (10.0 - 15.0 * t + 6.0 * t * t)
        v = 1.0 - u
        wobble = math.sin(phase + u * math.pi * 3.0) * tremor * math.sin(u * math.pi)
        px = v * v * sx + 2.0 * v * u * cx + u * u * tx - (dy / dist) * wobble
        py = v * v * sy + 2.0 * v * u * cy + u * u * ty + (dx / dist) * wobble
        _send_abs_move(int(round(px)), int(round(py)))
        time.sleep(step_sleep)

    _send_abs_move(tx, ty)
    time.sleep(0.045)


def click_mouse(x=None, y=None, button='left', count=1, restore_cursor=False):
    restore_pos = None
    if x is not None and y is not None:
        tx, ty = int(x), int(y)
        if restore_cursor:
            restore_pos = get_pointer()
            _send_abs_move(tx, ty)
            time.sleep(0.055)
        else:
            move_mouse(tx, ty)
    else:
        tx, ty = get_pointer()
    down_flag = MOUSEEVENTF_RIGHTDOWN if button == 'right' else MOUSEEVENTF_LEFTDOWN
    up_flag = MOUSEEVENTF_RIGHTUP if button == 'right' else MOUSEEVENTF_LEFTUP
    for i in range(max(1, int(count))):
        send_inputs([
            INPUT(type=INPUT_MOUSE, union=INPUT_UNION(mi=MOUSEINPUT(dwFlags=down_flag, dwExtraInfo=OUR_TAG))),
        ])
        time.sleep(0.025)
        send_inputs([
            INPUT(type=INPUT_MOUSE, union=INPUT_UNION(mi=MOUSEINPUT(dwFlags=up_flag, dwExtraInfo=OUR_TAG))),
        ])
        if i + 1 < count:
            time.sleep(0.065)
    if restore_pos is not None:
        time.sleep(0.075)
        _send_abs_move(int(restore_pos[0]), int(restore_pos[1]))
    return int(tx), int(ty)


def scroll_mouse(dy=0, dx=0, x=None, y=None):
    if x is not None and y is not None:
        move_mouse(int(x), int(y))
    ev = []
    if dy:
        ev.append(
            INPUT(
                type=INPUT_MOUSE,
                union=INPUT_UNION(
                    mi=MOUSEINPUT(
                        mouseData=ctypes.c_uint32(int(dy)).value,
                        dwFlags=MOUSEEVENTF_WHEEL,
                        dwExtraInfo=OUR_TAG,
                    )
                ),
            )
        )
    if dx:
        ev.append(
            INPUT(
                type=INPUT_MOUSE,
                union=INPUT_UNION(
                    mi=MOUSEINPUT(
                        mouseData=ctypes.c_uint32(int(dx)).value,
                        dwFlags=MOUSEEVENTF_HWHEEL,
                        dwExtraInfo=OUR_TAG,
                    )
                ),
            )
        )
    send_inputs(ev)


def type_text(text):
    for ch in str(text or ''):
        if ch == '\n':
            press_combo('enter')
            continue
        code = ord(ch)
        send_inputs([
            INPUT(type=INPUT_KEYBOARD, union=INPUT_UNION(ki=KEYBDINPUT(wVk=0, wScan=code, dwFlags=KEYEVENTF_UNICODE, dwExtraInfo=OUR_TAG))),
            INPUT(type=INPUT_KEYBOARD, union=INPUT_UNION(ki=KEYBDINPUT(wVk=0, wScan=code, dwFlags=KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, dwExtraInfo=OUR_TAG))),
        ])
        time.sleep(0.005)


def set_clipboard_text(text):
    normalized = str(text or '').replace('\r\n', '\n').replace('\r', '\n').replace('\n', '\r\n')
    raw = (normalized + '\x00').encode('utf-16-le')
    hmem = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(raw))
    if not hmem:
        raise OSError('GlobalAlloc failed for clipboard text')
    ptr = kernel32.GlobalLock(hmem)
    if not ptr:
        kernel32.GlobalFree(hmem)
        raise OSError('GlobalLock failed for clipboard text')
    try:
        ctypes.memmove(ptr, raw, len(raw))
    finally:
        kernel32.GlobalUnlock(hmem)

    opened = False
    for _ in range(6):
        if user32.OpenClipboard(None):
            opened = True
            break
        time.sleep(0.02)
    if not opened:
        kernel32.GlobalFree(hmem)
        raise OSError('OpenClipboard failed')
    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_UNICODETEXT, hmem):
            kernel32.GlobalFree(hmem)
            raise OSError('SetClipboardData failed')
    finally:
        user32.CloseClipboard()


def paste_text(text):
    set_clipboard_text(text)
    time.sleep(0.03)
    press_combo('ctrl+v')


def resolve_vk(tok):
    t = tok.strip().lower()
    if t in VK_MAP:
        return VK_MAP[t]
    if len(t) == 1:
        if 'a' <= t <= 'z':
            return ord(t.upper())
        if '0' <= t <= '9':
            return ord(t)
    return None


def press_combo(chord):
    parts = [p.strip() for p in str(chord or '').split('+') if p.strip()]
    vks = []
    for p in parts:
        vk = resolve_vk(p)
        if vk is None:
            raise ValueError(f'Unknown key in chord: {p}')
        vks.append(vk)
    downs = [
        INPUT(
            type=INPUT_KEYBOARD,
            union=INPUT_UNION(ki=KEYBDINPUT(wVk=vk, dwFlags=(KEYEVENTF_EXTENDEDKEY if vk in EXTENDED_VKS else 0), dwExtraInfo=OUR_TAG)),
        )
        for vk in vks
    ]
    ups = [
        INPUT(
            type=INPUT_KEYBOARD,
            union=INPUT_UNION(ki=KEYBDINPUT(wVk=vk, dwFlags=KEYEVENTF_KEYUP | (KEYEVENTF_EXTENDEDKEY if vk in EXTENDED_VKS else 0), dwExtraInfo=OUR_TAG)),
        )
        for vk in reversed(vks)
    ]
    send_inputs(downs)
    if len(vks) > 1:
        time.sleep(0.035)
    send_inputs(ups)


def _get_title(hwnd):
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ''
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, length + 1)
    return buf.value.strip()


def _get_rect(hwnd):
    r = wt.RECT()
    if user32.GetWindowRect(hwnd, ctypes.byref(r)):
        return r.left, r.top, r.right, r.bottom
    return None


def _get_class(hwnd):
    buf = ctypes.create_unicode_buffer(128)
    user32.GetClassNameW(hwnd, buf, 128)
    return buf.value.strip()


def find_orb_windows():
    matches = []
    EnumWindowsProc = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(hwnd, lparam):
        t = _get_title(hwnd)
        if t.upper() != 'SIGMA':
            return True
        cls = _get_class(hwnd)
        if 'Chrome_WidgetWin' in cls or 'Edge' in cls or 'ApplicationFrameWindow' in cls:
            matches.append(hwnd)
        return True

    user32.EnumWindows(EnumWindowsProc(cb), 0)
    return matches


def force_foreground_hwnd(hwnd):
    if not hwnd:
        return False
    try:
        user32.AllowSetForegroundWindow(-1)  # ASFW_ANY
    except Exception:
        pass
    try:
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        else:
            user32.ShowWindow(hwnd, 5)  # SW_SHOW
    except Exception:
        pass
    fg = user32.GetForegroundWindow()
    if fg == hwnd:
        return True
    cur_tid = ctypes.windll.kernel32.GetCurrentThreadId()
    fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
    tgt_tid = user32.GetWindowThreadProcessId(hwnd, None)
    if fg_tid and fg_tid != cur_tid:
        user32.AttachThreadInput(cur_tid, fg_tid, True)
    if tgt_tid and tgt_tid != cur_tid:
        user32.AttachThreadInput(cur_tid, tgt_tid, True)
    try:
        # Alt-key unlock prevents Windows taskbar blink and forces foreground focus handoff
        VK_MENU = 0x12
        KEYEVENTF_KEYUP = 0x0002
        user32.keybd_event(VK_MENU, 0, 0, 0)
        user32.keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0)
        try:
            user32.SwitchToThisWindow(hwnd, True)
        except Exception:
            pass
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
    finally:
        if fg_tid and fg_tid != cur_tid:
            user32.AttachThreadInput(cur_tid, fg_tid, False)
        if tgt_tid and tgt_tid != cur_tid:
            user32.AttachThreadInput(cur_tid, tgt_tid, False)
    return user32.GetForegroundWindow() == hwnd


def _shape_orb_circle(hwnd):
    try:
        GWL_STYLE = -16
        GWL_EXSTYLE = -20
        WS_CAPTION = 0x00C00000
        WS_THICKFRAME = 0x00040000
        WS_MINIMIZEBOX = 0x00020000
        WS_MAXIMIZEBOX = 0x00010000
        WS_BORDER = 0x00800000
        WS_POPUP = 0x80000000
        WS_EX_DLGMODALFRAME = 0x00000001
        WS_EX_WINDOWEDGE = 0x00000100
        WS_EX_CLIENTEDGE = 0x00000200
        SWP_FRAMECHANGED = 0x0020

        style = user32.GetWindowLongW(hwnd, GWL_STYLE)
        new_style = (style & ~(WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_BORDER)) | WS_POPUP
        if new_style != style:
            user32.SetWindowLongW(hwnd, GWL_STYLE, new_style)

        ex = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
        new_ex = ex & ~(WS_EX_DLGMODALFRAME | WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE)
        if new_ex != ex:
            user32.SetWindowLongW(hwnd, GWL_EXSTYLE, new_ex)

        user32.SetWindowPos(
            hwnd,
            wt.HWND(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        )
        rect = _get_rect(hwnd)
        if rect:
            w = max(80, rect[2] - rect[0])
            h = max(80, rect[3] - rect[1])
            side = min(w, h)
            ox = (w - side) // 2
            oy = (h - side) // 2
            pad = 4
            gdi32 = ctypes.windll.gdi32
            gdi32.CreateEllipticRgn.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int]
            gdi32.CreateEllipticRgn.restype = wt.HRGN
            user32.SetWindowRgn.argtypes = [wt.HWND, wt.HRGN, wt.BOOL]
            user32.SetWindowRgn.restype = ctypes.c_int
            rgn = gdi32.CreateEllipticRgn(ox + pad, oy + pad, ox + side - pad, oy + side - pad)
            if rgn:
                user32.SetWindowRgn(hwnd, rgn, True)
    except Exception:
        pass


def hide_orb_bridge():
    hwnds = find_orb_windows()
    if not hwnds:
        return {'found': False, 'hwnd': 0}
    GWL_STYLE = -16
    GWL_EXSTYLE = -20
    WS_CAPTION = 0x00C00000
    WS_THICKFRAME = 0x00040000
    WS_MINIMIZEBOX = 0x00020000
    WS_MAXIMIZEBOX = 0x00010000
    WS_BORDER = 0x00800000
    WS_POPUP = 0x80000000
    WS_EX_LAYERED = 0x00080000
    WS_EX_TRANSPARENT = 0x00000020
    WS_EX_TOOLWINDOW = 0x00000080
    WS_EX_NOACTIVATE = 0x08000000
    WS_EX_APPWINDOW = 0x00040000
    SWP_FRAMECHANGED = 0x0020
    LWA_ALPHA = 2
    for hwnd in hwnds:
        try:
            style = user32.GetWindowLongW(hwnd, GWL_STYLE)
            new_style = (style & ~(WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_BORDER)) | WS_POPUP
            user32.SetWindowLongW(hwnd, GWL_STYLE, new_style)
            ex = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
            new_ex = (ex & ~WS_EX_APPWINDOW) | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
            user32.SetWindowLongW(hwnd, GWL_EXSTYLE, new_ex)
            user32.SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA)
            user32.ShowWindow(hwnd, SW_SHOWNA)
            user32.SetWindowPos(
                hwnd,
                wt.HWND(0),
                -3200,
                -3200,
                160,
                160,
                SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
            )
        except Exception:
            pass
    return {'found': True, 'hwnd': int(hwnds[0]), 'count': len(hwnds), 'bridged': True}


def bring_orb_front(activate=True, topmost=True):
    hwnds = find_orb_windows()
    if not hwnds:
        return {'found': False, 'hwnd': 0, 'topmost': bool(topmost)}
    hwnd = hwnds[0]
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, SW_RESTORE)
    else:
        user32.ShowWindow(hwnd, SW_SHOW if activate else SW_SHOWNA)

    _shape_orb_circle(hwnd)

    z_hwnd = wt.HWND(HWND_TOPMOST if topmost else HWND_NOTOPMOST)
    flags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | (0 if activate else SWP_NOACTIVATE)
    user32.SetWindowPos(hwnd, z_hwnd, 0, 0, 0, 0, flags)
    if activate:
        force_foreground_hwnd(hwnd)
    return {'found': True, 'hwnd': int(hwnd), 'topmost': bool(topmost)}


def _is_sigma_or_shell(title):
    t = (title or '').strip()
    u = t.upper()
    if not t:
        return True
    if u in (
        'SIGMA',
        'SIGMA ORB',
        'SIGMA ISLAND',
        'SIGMA SIRI ORB',
        'SIGMA PILOT',
        'SIGMA AI',
        'SIGMA HUD',
        'SIGMA POINTER',
        'SIGMA POINTER OVERLAY',
        'PROGRAM MANAGER',
        'WINDOWS INPUT EXPERIENCE',
        'MICROSOFT TEXT INPUT APPLICATION',
        'TASK SWITCHING',
        'SEARCH',
        'START',
    ):
        return True
    if u.startswith(('SIGMA //', 'SIGMA ORB', 'SIGMA OVERLAY', 'SIGMA MONITOR', 'ADMINISTRATOR: SIGMA', 'SELECT SIGMA')):
        return True
    return False


def _is_cloaked_or_tool(hwnd):
    GWL_EXSTYLE = -20
    WS_EX_TOOLWINDOW = 0x00000080
    ex = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    if ex & WS_EX_TOOLWINDOW:
        return True
    try:
        dwmapi = ctypes.windll.dwmapi
        cloaked = ctypes.c_int(0)
        hr = dwmapi.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked))
        if hr == 0 and cloaked.value != 0:
            return True
    except Exception:
        pass
    return False


def find_target_app_window():
    fg = user32.GetForegroundWindow()
    fg_title = _get_title(fg) if fg else ''
    if fg and not _is_sigma_or_shell(fg_title) and not _is_cloaked_or_tool(fg):
        return fg, fg_title, _get_rect(fg)

    found = [0, '', None]
    EnumWindowsProc = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(hwnd, lparam):
        if not user32.IsWindowVisible(hwnd) or user32.IsIconic(hwnd):
            return True
        if _is_cloaked_or_tool(hwnd):
            return True
        t = _get_title(hwnd)
        if _is_sigma_or_shell(t):
            return True
        rect = _get_rect(hwnd)
        if not rect or (rect[2] - rect[0]) < 200 or (rect[3] - rect[1]) < 120:
            return True
        found[0], found[1], found[2] = hwnd, t, rect
        return False

    user32.EnumWindows(EnumWindowsProc(cb), 0)
    return found[0], found[1], found[2]


def focus_preferred_tab_app():
    """For browser/tab hotkeys like Ctrl+Tab, prefer the active/topmost browser or editor."""
    fg = user32.GetForegroundWindow()
    fg_proc = _get_proc_name(fg) if fg else ''
    fg_title = _get_title(fg) if fg else ''
    preferred = ('chrome', 'brave', 'msedge', 'firefox', 'opera', 'vivaldi', 'code', 'windowsterminal')
    if fg and fg_proc in preferred and not _is_sigma_or_shell(fg_title):
        return fg_title

    found = [0, '']
    EnumWindowsProc = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(hwnd, lparam):
        if not user32.IsWindowVisible(hwnd) or user32.IsIconic(hwnd) or _is_cloaked_or_tool(hwnd):
            return True
        t = _get_title(hwnd)
        if _is_sigma_or_shell(t):
            return True
        if _get_proc_name(hwnd) in preferred:
            found[0], found[1] = hwnd, t
            return False
        return True

    user32.EnumWindows(EnumWindowsProc(cb), 0)
    if found[0]:
        force_foreground_hwnd(found[0])
        time.sleep(0.06)
        return found[1]
    return focus_target_app(move_pointer_if_outside=False)


def focus_target_app(move_pointer_if_outside=False):
    hwnd, title, rect = find_target_app_window()
    if hwnd and hwnd != user32.GetForegroundWindow():
        # Briefly tap Alt/AttachThreadInput trick cleanly so Windows allows focus handoff from Orb/CLI
        cur_tid = ctypes.windll.kernel32.GetCurrentThreadId()
        fg_tid = user32.GetWindowThreadProcessId(user32.GetForegroundWindow(), None)
        tgt_tid = user32.GetWindowThreadProcessId(hwnd, None)
        if fg_tid and fg_tid != cur_tid:
            user32.AttachThreadInput(cur_tid, fg_tid, True)
        if tgt_tid and tgt_tid != cur_tid:
            user32.AttachThreadInput(cur_tid, tgt_tid, True)
        try:
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
        finally:
            if fg_tid and fg_tid != cur_tid:
                user32.AttachThreadInput(cur_tid, fg_tid, False)
            if tgt_tid and tgt_tid != cur_tid:
                user32.AttachThreadInput(cur_tid, tgt_tid, False)
        time.sleep(0.06)
    if move_pointer_if_outside and rect:
        px, py = get_pointer()
        if not (rect[0] <= px <= rect[2] and rect[1] <= py <= rect[3]):
            move_mouse((rect[0] + rect[2]) // 2, (rect[1] + rect[3]) // 2)
    return title


class MONITORINFO(ctypes.Structure):
    _fields_ = [
        ('cbSize', wt.DWORD),
        ('rcMonitor', wt.RECT),
        ('rcWork', wt.RECT),
        ('dwFlags', wt.DWORD),
    ]


def _get_proc_name(hwnd):
    pid = wt.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if not pid.value:
        return ''
    k32 = ctypes.windll.kernel32
    h = k32.OpenProcess(0x1000, False, pid.value)
    if not h:
        return ''
    try:
        buf = ctypes.create_unicode_buffer(260)
        sz = wt.DWORD(260)
        if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(sz)):
            return os.path.splitext(os.path.basename(buf.value))[0].lower()
    finally:
        k32.CloseHandle(h)
    return ''


def _find_matching_window(app_query=''):
    q = str(app_query or '').strip().lower()
    if q in ('files', 'file explorer', 'explorer', 'this pc'):
        q = 'explorer'
    elif q in ('vscode', 'vs code', 'visual studio code'):
        q = 'code'
    elif q in ('google chrome', 'chrome'):
        q = 'chrome'
    elif q in ('brave browser', 'brave'):
        q = 'brave'
    elif q in ('edge', 'microsoft edge', 'msedge'):
        q = 'msedge'
    elif q in ('word', 'microsoft word'):
        q = 'winword'
    elif q in ('excel', 'microsoft excel'):
        q = 'excel'
    elif q in ('calculator', 'calc'):
        q = 'calculatorapp'

    fg = user32.GetForegroundWindow()
    if not q:
        fg_title = _get_title(fg) if fg else ''
        if fg and not _is_sigma_or_shell(fg_title):
            return fg, fg_title, _get_proc_name(fg)
        hwnd, title, _ = find_target_app_window()
        return hwnd, title, (_get_proc_name(hwnd) if hwnd else '')

    candidates = []
    EnumWindowsProc = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(hwnd, lparam):
        if not user32.IsWindowVisible(hwnd):
            return True
        t = _get_title(hwnd)
        if not t or _is_sigma_or_shell(t):
            return True
        if _is_cloaked_or_tool(hwnd) and not user32.IsIconic(hwnd):
            return True
        rect = _get_rect(hwnd)
        if not user32.IsIconic(hwnd) and (not rect or (rect[2] - rect[0]) < 180 or (rect[3] - rect[1]) < 100):
            return True
        proc = _get_proc_name(hwnd)
        if (q == 'explorer' and _get_class(hwnd) == 'CabinetWClass') or q == proc or q in proc or q in t.lower():
            candidates.append((hwnd, t, proc))
        return True

    user32.EnumWindows(EnumWindowsProc(cb), 0)
    if not candidates:
        return 0, '', ''
    for item in candidates:
        if item[0] == fg:
            return item
    # Prefer exact process-name match over substring title match
    for item in candidates:
        if item[2] == q:
            return item
    return candidates[0]


def perform_window_op(op, app_query=''):
    if op == 'show_desktop':
        press_combo('win+d')
        return {'ok': True, 'op': op, 'target': 'Desktop'}
    if op == 'switch_apps':
        press_combo('alt+tab')
        return {'ok': True, 'op': op, 'target': 'Window Switcher'}

    hwnd, title, proc = _find_matching_window(app_query)
    if op == 'find':
        fg = user32.GetForegroundWindow()
        return {
            'ok': True,
            'op': op,
            'found': bool(hwnd),
            'hwnd': int(hwnd) if hwnd else 0,
            'target': title or proc,
            'proc': proc,
            'foreground': bool(hwnd and fg == hwnd),
        }
    if op == 'check_fg':
        fg = user32.GetForegroundWindow()
        fg_proc = _get_proc_name(fg) if fg else ''
        fg_title = _get_title(fg) if fg else ''
        q_low = str(app_query or '').strip().lower()
        is_fg = bool(hwnd and fg == hwnd) or bool(q_low and (q_low in fg_proc or q_low in fg_title.lower()))
        return {
            'ok': True,
            'op': op,
            'found': bool(hwnd),
            'foreground': is_fg,
            'fgProc': fg_proc,
            'fgTitle': fg_title,
            'target': title or proc or fg_title,
        }
    if not hwnd:
        return {'ok': False, 'found': False, 'op': op, 'error': f'No matching open window found for "{app_query}".'}

    if op == 'minimize':
        user32.ShowWindow(hwnd, 6)  # SW_MINIMIZE
        return {'ok': True, 'op': op, 'target': title or proc}
    if op == 'maximize':
        user32.ShowWindow(hwnd, 3)  # SW_MAXIMIZE
        return {'ok': True, 'op': op, 'target': title or proc}
    if op in ('restore', 'focus'):
        is_fg = force_foreground_hwnd(hwnd)
        rect = _get_rect(hwnd)
        return {
            'ok': True,
            'found': True,
            'op': op,
            'hwnd': int(hwnd),
            'target': title or proc,
            'proc': proc,
            'foreground': bool(is_fg),
            'bounds': list(rect) if rect else None,
        }
    if op == 'close_window':
        # WM_SYSCOMMAND SC_CLOSE respects save prompts cleanly
        user32.PostMessageW(hwnd, 0x0112, 0xF060, 0)
        return {'ok': True, 'op': op, 'target': title or proc}
    if op in ('snap_left', 'snap_right'):
        if user32.IsIconic(hwnd) or user32.IsZoomed(hwnd):
            user32.ShowWindow(hwnd, 9)
            time.sleep(0.12)
        hmon = user32.MonitorFromWindow(hwnd, 2)  # MONITOR_DEFAULTTONEAREST
        mi = MONITORINFO()
        mi.cbSize = ctypes.sizeof(MONITORINFO)
        if not user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
            return {'ok': False, 'op': op, 'error': 'Could not read monitor work area.'}
        wa = mi.rcWork
        ww = wa.right - wa.left
        wh = wa.bottom - wa.top
        half = ww // 2
        x = wa.left if op == 'snap_left' else (wa.left + half)
        w = half if op == 'snap_left' else (ww - half)
        user32.SetWindowPos(wt.HWND(hwnd), wt.HWND(0), x, wa.top, w, wh, 0x0040)
        force_foreground_hwnd(hwnd)
        return {'ok': True, 'op': op, 'target': title or proc, 'bounds': [x, wa.top, w, wh]}

    return {'ok': False, 'op': op, 'error': f'Unsupported window op: {op}'}


def attach_file_dialog(file_path):
    if not file_path or not os.path.isfile(file_path):
        return {'ok': False, 'error': 'Remembered file does not exist on disk.'}
    fg = user32.GetForegroundWindow()
    cls = _get_class(fg) if fg else ''
    if cls != '#32770':
        # Scan top-level visible #32770 Open dialog
        found = [0]
        EnumWindowsProc = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

        def cb(hwnd, lparam):
            if user32.IsWindowVisible(hwnd) and _get_class(hwnd) == '#32770':
                found[0] = hwnd
                return False
            return True

        user32.EnumWindows(EnumWindowsProc(cb), 0)
        fg = found[0]
    if not fg:
        return {'ok': False, 'error': 'No Open File dialog (#32770) is open. Click Choose File / Attach in your app first.'}

    force_foreground_hwnd(fg)
    time.sleep(0.12)
    press_combo('alt+n')
    time.sleep(0.08)
    type_text(os.path.abspath(file_path))
    time.sleep(0.08)
    press_combo('enter')
    return {'ok': True, 'file': os.path.basename(file_path)}


def dispatch_cmd(cmd):
    act = cmd.get('action', '')
    if act == 'pointer':
        x, y = get_pointer()
        return {'ok': True, 'x': x, 'y': y}
    if act == 'move':
        move_mouse(int(cmd['x']), int(cmd['y']))
        return {'ok': True, 'x': int(cmd['x']), 'y': int(cmd['y'])}
    if act == 'move_rel':
        sx, sy = get_pointer()
        if cmd.get('center'):
            vw = max(1, user32.GetSystemMetrics(0))
            vh = max(1, user32.GetSystemMetrics(1))
            tx, ty = vw // 2, vh // 2
        else:
            tx = max(5, sx + int(cmd.get('dx', 0)))
            ty = max(5, sy + int(cmd.get('dy', 0)))
        move_mouse(tx, ty)
        return {'ok': True, 'x': tx, 'y': ty}
    if act == 'click':
        cx, cy = click_mouse(
            cmd.get('x'),
            cmd.get('y'),
            cmd.get('button', 'left'),
            int(cmd.get('count', 1)),
            bool(cmd.get('restore_cursor', False)),
        )
        return {'ok': True, 'x': cx, 'y': cy, 'button': cmd.get('button', 'left'), 'count': int(cmd.get('count', 1))}
    if act == 'scroll':
        target_title = focus_target_app(move_pointer_if_outside=(cmd.get('x') is None))
        scroll_mouse(int(cmd.get('dy', 0)), int(cmd.get('dx', 0)), cmd.get('x'), cmd.get('y'))
        return {'ok': True, 'dy': int(cmd.get('dy', 0)), 'dx': int(cmd.get('dx', 0)), 'target': target_title}
    if act == 'type':
        target_title = focus_target_app(move_pointer_if_outside=False)
        txt = str(cmd.get('text', ''))
        type_text(txt)
        return {'ok': True, 'chars': len(txt), 'target': target_title}
    if act == 'paste':
        txt = str(cmd.get('text', ''))
        x, y = cmd.get('x'), cmd.get('y')
        target_title = ''
        if x is not None and y is not None:
            click_mouse(int(x), int(y), 'left', 1, bool(cmd.get('restore_cursor', False)))
            time.sleep(0.08)
        else:
            target_title = focus_target_app(move_pointer_if_outside=False)
            time.sleep(0.05)
        if cmd.get('replace_all'):
            press_combo('ctrl+a')
            time.sleep(0.07)
        paste_text(txt)
        return {'ok': True, 'chars': len(txt), 'target': target_title}
    if act == 'orb_front':
        res = bring_orb_front(activate=bool(cmd.get('activate', True)), topmost=bool(cmd.get('topmost', True)))
        return {'ok': True, **res}
    if act == 'orb_bridge':
        res = hide_orb_bridge()
        return {'ok': True, **res}
    if act == 'orb_back':
        res = bring_orb_front(activate=False, topmost=False)
        return {'ok': True, **res}
    if act == 'window_op':
        return perform_window_op(str(cmd.get('op', '')), str(cmd.get('app', '')))
    if act == 'attach_file':
        return attach_file_dialog(str(cmd.get('path', '')))
    if act == 'press':
        chord = str(cmd.get('chord', '')).strip().lower()
        tab_chords = {'ctrl+tab', 'ctrl+shift+tab', 'ctrl+t', 'ctrl+w', 'ctrl+shift+t', 'ctrl+l', 'alt+left', 'alt+right', 'ctrl+1', 'ctrl+2', 'ctrl+3', 'ctrl+4', 'ctrl+5', 'ctrl+6', 'ctrl+7', 'ctrl+8', 'ctrl+9'}
        if chord in tab_chords:
            target_title = focus_preferred_tab_app()
        else:
            target_title = focus_target_app(move_pointer_if_outside=False)
        press_combo(chord)
        return {'ok': True, 'chord': chord, 'target': target_title}
    raise ValueError(f'Unknown action: {act}')


def main():
    if '--daemon' in sys.argv:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                out = dispatch_cmd(json.loads(line))
            except Exception as err:
                out = {'ok': False, 'error': str(err)}
            sys.stdout.write(json.dumps(out) + '\n')
            sys.stdout.flush()
        return

    raw = sys.argv[1] if len(sys.argv) > 1 else '{}'
    print(json.dumps(dispatch_cmd(json.loads(raw))), flush=True)


if __name__ == '__main__':
    main()
