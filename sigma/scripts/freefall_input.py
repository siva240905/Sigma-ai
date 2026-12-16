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

user32 = ctypes.WinDLL('user32', use_last_error=True)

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
        cx, cy = click_mouse(cmd.get('x'), cmd.get('y'), cmd.get('button', 'left'), int(cmd.get('count', 1)))
        print(json.dumps({'ok': True, 'x': cx, 'y': cy, 'button': cmd.get('button', 'left'), 'count': int(cmd.get('count', 1))}))
    elif act == 'scroll':
        scroll_mouse(int(cmd.get('dy', 0)), int(cmd.get('dx', 0)), cmd.get('x'), cmd.get('y'))
        print(json.dumps({'ok': True, 'dy': int(cmd.get('dy', 0)), 'dx': int(cmd.get('dx', 0))}))
    elif act == 'type':
        txt = str(cmd.get('text', ''))
        type_text(txt)
        print(json.dumps({'ok': True, 'chars': len(txt)}))
    elif act == 'press':
        chord = str(cmd.get('chord', ''))
        press_combo(chord)
        print(json.dumps({'ok': True, 'chord': chord}))
    else:
        raise ValueError(f'Unknown action: {act}')


if __name__ == '__main__':
    main()
