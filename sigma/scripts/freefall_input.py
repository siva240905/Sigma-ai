"""Win32 SendInput desktop executor inspired by walidboulanouar/freefall.

Zero external dependencies (ctypes only), per-monitor DPI aware, marks injected
input with Freefall's OUR_TAG = 0x05C7D1FE.
"""

import ctypes
import ctypes.wintypes as wt
import json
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


def move_mouse(x, y):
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
    time.sleep(0.03)


def click_mouse(x=None, y=None, button='left', count=1):
    if x is not None and y is not None:
        move_mouse(int(x), int(y))
    else:
        x, y = get_pointer()
    down_flag = MOUSEEVENTF_RIGHTDOWN if button == 'right' else MOUSEEVENTF_LEFTDOWN
    up_flag = MOUSEEVENTF_RIGHTUP if button == 'right' else MOUSEEVENTF_LEFTUP
    for i in range(max(1, int(count))):
        send_inputs([
            INPUT(type=INPUT_MOUSE, union=INPUT_UNION(mi=MOUSEINPUT(dwFlags=down_flag, dwExtraInfo=OUR_TAG))),
            INPUT(type=INPUT_MOUSE, union=INPUT_UNION(mi=MOUSEINPUT(dwFlags=up_flag, dwExtraInfo=OUR_TAG))),
        ])
        if i + 1 < count:
            time.sleep(0.06)
    return int(x), int(y)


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
    send_inputs(downs + ups)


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
        return
    fg = user32.GetForegroundWindow()
    if fg == hwnd:
        return
    cur_tid = ctypes.windll.kernel32.GetCurrentThreadId()
    fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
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


def bring_orb_front(activate=True, topmost=True):
    hwnds = find_orb_windows()
    if not hwnds:
        return {'found': False, 'hwnd': 0, 'topmost': bool(topmost)}
    hwnd = hwnds[0]
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, SW_RESTORE)
    else:
        user32.ShowWindow(hwnd, SW_SHOW if activate else SW_SHOWNA)

    z_hwnd = wt.HWND(HWND_TOPMOST if topmost else HWND_NOTOPMOST)
    flags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | (0 if activate else SWP_NOACTIVATE)
    user32.SetWindowPos(hwnd, z_hwnd, 0, 0, 0, 0, flags)
    if activate:
        force_foreground_hwnd(hwnd)
    return {'found': True, 'hwnd': int(hwnd), 'topmost': bool(topmost)}


def _is_sigma_or_shell(title):
    u = title.upper()
    return (not title) or ('SIGMA' in u) or title in ('Program Manager', 'Windows Input Experience', 'Task Switching')


def find_target_app_window():
    fg = user32.GetForegroundWindow()
    fg_title = _get_title(fg) if fg else ''
    if fg and not _is_sigma_or_shell(fg_title):
        return fg, fg_title, _get_rect(fg)

    found = [0, '', None]
    EnumWindowsProc = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(hwnd, lparam):
        if not user32.IsWindowVisible(hwnd) or user32.IsIconic(hwnd):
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


def main():
    raw = sys.argv[1] if len(sys.argv) > 1 else '{}'
    cmd = json.loads(raw)
    act = cmd.get('action', '')
    if act == 'pointer':
        x, y = get_pointer()
        print(json.dumps({'ok': True, 'x': x, 'y': y}))
    elif act == 'move':
        move_mouse(int(cmd['x']), int(cmd['y']))
        print(json.dumps({'ok': True, 'x': int(cmd['x']), 'y': int(cmd['y'])}))
    elif act == 'click':
        if cmd.get('x') is None or cmd.get('y') is None:
            focus_target_app(move_pointer_if_outside=False)
        cx, cy = click_mouse(cmd.get('x'), cmd.get('y'), cmd.get('button', 'left'), int(cmd.get('count', 1)))
        print(json.dumps({'ok': True, 'x': cx, 'y': cy, 'button': cmd.get('button', 'left'), 'count': int(cmd.get('count', 1))}))
    elif act == 'scroll':
        target_title = focus_target_app(move_pointer_if_outside=(cmd.get('x') is None))
        scroll_mouse(int(cmd.get('dy', 0)), int(cmd.get('dx', 0)), cmd.get('x'), cmd.get('y'))
        print(json.dumps({'ok': True, 'dy': int(cmd.get('dy', 0)), 'dx': int(cmd.get('dx', 0)), 'target': target_title}))
    elif act == 'type':
        target_title = focus_target_app(move_pointer_if_outside=False)
        txt = str(cmd.get('text', ''))
        type_text(txt)
        print(json.dumps({'ok': True, 'chars': len(txt), 'target': target_title}))
    elif act == 'orb_front':
        res = bring_orb_front(activate=bool(cmd.get('activate', True)), topmost=bool(cmd.get('topmost', True)))
        print(json.dumps({'ok': True, **res}))
    elif act == 'orb_back':
        res = bring_orb_front(activate=False, topmost=False)
        print(json.dumps({'ok': True, **res}))
    elif act == 'press':
        target_title = focus_target_app(move_pointer_if_outside=False)
        chord = str(cmd.get('chord', ''))
        press_combo(chord)
        print(json.dumps({'ok': True, 'chord': chord, 'target': target_title}))
    else:
        raise ValueError(f'Unknown action: {act}')


if __name__ == '__main__':
    main()
