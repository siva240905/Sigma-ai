"""Transparent Design 8 Orbit Rings floating Sigma overlay (32-bit per-pixel alpha, lightweight 8GB RAM)."""

import ctypes
import ctypes.wintypes as wt
import json
import math
import os
import queue
import re
import sys
import threading
import time
import urllib.request
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

user32 = ctypes.WinDLL('user32', use_last_error=True)
gdi32 = ctypes.WinDLL('gdi32', use_last_error=True)
kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

WS_POPUP = 0x80000000
WS_EX_LAYERED = 0x00080000
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000

HWND_TOPMOST = -1
HWND_NOTOPMOST = -2
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOACTIVATE = 0x0010
SWP_SHOWWINDOW = 0x0040
SW_SHOWNA = 8
SW_HIDE = 0

WM_DESTROY = 0x0002
WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
WM_RBUTTONUP = 0x0205
WM_MOUSEMOVE = 0x0200
WM_SETCURSOR = 0x0020
WM_TIMER = 0x0113

MF_STRING = 0x0000
MF_SEPARATOR = 0x0800
TPM_RETURNCMD = 0x0100
TPM_NONOTIFY = 0x0080
TPM_RIGHTBUTTON = 0x0002

CMD_ACTIVATE = 101
CMD_RESET_POS = 102
CMD_HIDE_ORB = 103
CMD_CLOSE_SIGMA = 104

ULW_ALPHA = 0x00000002
AC_SRC_OVER = 0x00
AC_SRC_ALPHA = 0x01
DIB_RGB_COLORS = 0
IDC_HAND = 32649
ERROR_ALREADY_EXISTS = 183

# Compact floating Orbit Rings window: optional live caption above + tilted Orbit Rings below
WIN_W = 200
WIN_H = 148
ORB_R = 40
ORB_CX = WIN_W // 2
ORB_CY = WIN_H - 48
MARGIN_RIGHT = 14
MARGIN_BOTTOM = 12
IDLE_TIMER_MS = 260
ACTIVE_TIMER_MS = 75

DATA_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'data'))
POS_FILE = os.path.join(DATA_DIR, 'orb-position.json')


def parse_hex_rgb(hex_color, default=(34, 211, 238)):
    s = str(hex_color or '').strip().lstrip('#')
    if len(s) == 6:
        try:
            return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
        except Exception:
            pass
    return default


_TA_LOANWORDS = {
    'சிக்மா': 'sigma', 'யூடியூப்': 'youtube', 'கூகுள்': 'google', 'குரோம்': 'chrome',
    'வாட்ஸ்அப்': 'whatsapp', 'இன்ஸ்டாகிராம்': 'instagram', 'ஓபன்': 'open',
    'க்ளோஸ்': 'close', 'ப்ளே': 'play', 'ஸ்டாப்': 'stop', 'சர்ச்': 'search',
    'டைம்': 'time', 'டேட்': 'date', 'ஹலோ': 'hello', 'ஹாய்': 'hi', 'ப்ரோ': 'bro',
    'தமிழ்': 'tamil', 'இங்கிலீஷ்': 'english', 'தங்கிலீஷ்': 'thanglish',
    'வணக்கம்': 'vanakkam', 'நன்றி': 'nandri', 'சரி': 'sari', 'ஆமா': 'aama',
    'இல்ல': 'illa', 'இல்லை': 'illai', 'போதும்': 'podhum', 'சொல்லு': 'sollu',
    'கேளு': 'kelu', 'பேசு': 'pesu', 'நிறுத்து': 'niruthu', 'பாரு': 'paaru',
    'என்ன': 'enna', 'எப்படி': 'eppadi', 'எங்க': 'enga', 'இப்போ': 'ippo',
    'இருக்கேன்': 'irukken', 'நல்லா': 'nalla', 'இருக்கா': 'irukka', 'பண்ணு': 'pannu',
    'பண்ணுங்க': 'pannunga', 'கேக்குறேன்': 'kekkuren', 'கேள்வி': 'kelvi',
    'பாட்டு': 'paattu', 'வீடியோ': 'video', 'மெசேஜ்': 'message', 'கால்': 'call',
    'அனுப்பு': 'anuppu', 'போடு': 'podu', 'மச்சான்': 'machan', 'முடிஞ்சிடுச்சு': 'mudinjiduchu',
}
_TA_INDEP_VOWELS = {
    'அ': 'a', 'ஆ': 'aa', 'இ': 'i', 'ஈ': 'ee', 'உ': 'u', 'ஊ': 'oo',
    'எ': 'e', 'ஏ': 'ae', 'ஐ': 'ai', 'ஒ': 'o', 'ஓ': 'oo', 'ஔ': 'au', 'ஃ': 'h',
}
_TA_CONSONANTS = {
    'க': 'k', 'ங': 'ng', 'ச': 's', 'ஞ': 'nj', 'ட': 't', 'ண': 'n',
    'த': 'th', 'ந': 'n', 'ன': 'n', 'ப': 'p', 'ம': 'm', 'ய': 'y',
    'ர': 'r', 'ற': 'r', 'ல': 'l', 'ள': 'l', 'ழ': 'zh', 'வ': 'v',
    'ஷ': 'sh', 'ஸ': 's', 'ஹ': 'h', 'ஜ': 'j',
}
_TA_VOWEL_SIGNS = {
    'ா': 'aa', 'ி': 'i', 'ீ': 'ee', 'ு': 'u', 'ூ': 'oo',
    'ெ': 'e', 'ே': 'ae', 'ை': 'ai', 'ொ': 'o', 'ோ': 'oo', 'ௌ': 'au',
}
_TA_PULLI = '்'


def _transliterate_tamil_word(word):
    if not any('\u0B80' <= ch <= '\u0BFF' for ch in word):
        return word
    if word in _TA_LOANWORDS:
        return _TA_LOANWORDS[word]
    out = []
    i = 0
    n = len(word)
    while i < n:
        ch = word[i]
        if ch in _TA_INDEP_VOWELS:
            out.append(_TA_INDEP_VOWELS[ch])
            i += 1
            continue
        if ch in _TA_CONSONANTS:
            base = _TA_CONSONANTS[ch]
            if base == 'k' and i > 0 and i + 1 < n and word[i - 1] != ' ':
                prev_c = word[i - 1]
                if prev_c == 'ங':
                    base = 'g'
            elif base == 't' and i > 0 and word[i - 1] not in ('ட', _TA_PULLI, ' '):
                base = 'd'
            nxt = word[i + 1] if i + 1 < n else ''
            if nxt == _TA_PULLI:
                out.append(base)
                i += 2
            elif nxt in _TA_VOWEL_SIGNS:
                out.append(base + _TA_VOWEL_SIGNS[nxt])
                i += 2
            else:
                out.append(base + 'a')
                i += 1
            continue
        if ch in _TA_VOWEL_SIGNS:
            out.append(_TA_VOWEL_SIGNS[ch])
            i += 1
            continue
        if ch == _TA_PULLI:
            i += 1
            continue
        if '\u0B80' <= ch <= '\u0BFF':
            i += 1
            continue
        out.append(ch)
        i += 1
    return ''.join(out)


def tamil_to_thanglish(text):
    raw = str(text or '')
    if not raw or not any('\u0B80' <= ch <= '\u0BFF' for ch in raw):
        return raw
    parts = re.split(r'([^\u0B80-\u0BFF]+)', raw)
    return ''.join(_transliterate_tamil_word(p) for p in parts)


class BLENDFUNCTION(ctypes.Structure):
    _fields_ = [
        ('BlendOp', ctypes.c_ubyte),
        ('BlendFlags', ctypes.c_ubyte),
        ('SourceConstantAlpha', ctypes.c_ubyte),
        ('AlphaFormat', ctypes.c_ubyte),
    ]


class POINT(ctypes.Structure):
    _fields_ = [('x', wt.LONG), ('y', wt.LONG)]


class SIZE(ctypes.Structure):
    _fields_ = [('cx', wt.LONG), ('cy', wt.LONG)]


class MSG(ctypes.Structure):
    _fields_ = [
        ('hwnd', wt.HWND),
        ('message', wt.UINT),
        ('wParam', wt.WPARAM),
        ('lParam', wt.LPARAM),
        ('time', wt.DWORD),
        ('pt', POINT),
        ('lPrivate', wt.DWORD),
    ]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ('biSize', wt.DWORD),
        ('biWidth', wt.LONG),
        ('biHeight', wt.LONG),
        ('biPlanes', wt.WORD),
        ('biBitCount', wt.WORD),
        ('biCompression', wt.DWORD),
        ('biSizeImage', wt.DWORD),
        ('biXPelsPerMeter', wt.LONG),
        ('biYPelsPerMeter', wt.LONG),
        ('biClrUsed', wt.DWORD),
        ('biClrImportant', wt.DWORD),
    ]


WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)


class WNDCLASSEXW(ctypes.Structure):
    _fields_ = [
        ('cbSize', wt.UINT),
        ('style', wt.UINT),
        ('lpfnWndProc', WNDPROC),
        ('cbClsExtra', ctypes.c_int),
        ('cbWndExtra', ctypes.c_int),
        ('hInstance', wt.HINSTANCE),
        ('hIcon', wt.HICON),
        ('hCursor', wt.HCURSOR),
        ('hbrBackground', wt.HBRUSH),
        ('lpszMenuName', wt.LPCWSTR),
        ('lpszClassName', wt.LPCWSTR),
        ('hIconSm', wt.HICON),
    ]


user32.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
user32.DefWindowProcW.restype = ctypes.c_ssize_t
user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
user32.RegisterClassExW.restype = wt.ATOM
user32.CreateWindowExW.argtypes = [
    wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    wt.HWND, wt.HMENU, wt.HINSTANCE, wt.LPVOID
]
user32.CreateWindowExW.restype = wt.HWND
user32.GetDC.argtypes = [wt.HWND]
user32.GetDC.restype = wt.HDC
user32.UpdateLayeredWindow.argtypes = [
    wt.HWND, wt.HDC, ctypes.POINTER(POINT), ctypes.POINTER(SIZE),
    wt.HDC, ctypes.POINTER(POINT), wt.COLORREF, ctypes.POINTER(BLENDFUNCTION), wt.DWORD
]
user32.UpdateLayeredWindow.restype = wt.BOOL
user32.LoadCursorW.argtypes = [wt.HINSTANCE, wt.LPCWSTR]
user32.LoadCursorW.restype = wt.HCURSOR
user32.SetTimer.argtypes = [wt.HWND, ctypes.c_size_t, wt.UINT, wt.LPVOID]
user32.SetTimer.restype = ctypes.c_size_t
user32.KillTimer.argtypes = [wt.HWND, ctypes.c_size_t]
user32.KillTimer.restype = wt.BOOL
user32.CreatePopupMenu.argtypes = []
user32.CreatePopupMenu.restype = wt.HMENU
user32.AppendMenuW.argtypes = [wt.HMENU, wt.UINT, ctypes.c_size_t, wt.LPCWSTR]
user32.AppendMenuW.restype = wt.BOOL
user32.GetCursorPos.argtypes = [ctypes.POINTER(POINT)]
user32.GetCursorPos.restype = wt.BOOL
user32.SetForegroundWindow.argtypes = [wt.HWND]
user32.SetForegroundWindow.restype = wt.BOOL
user32.TrackPopupMenu.argtypes = [
    wt.HMENU, wt.UINT, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HWND, wt.LPVOID
]
user32.TrackPopupMenu.restype = wt.BOOL
user32.DestroyMenu.argtypes = [wt.HMENU]
user32.DestroyMenu.restype = wt.BOOL
user32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]
user32.ShowWindow.restype = wt.BOOL
user32.SetWindowPos.argtypes = [
    wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.UINT
]
user32.SetWindowPos.restype = wt.BOOL
user32.SetCursor.argtypes = [wt.HCURSOR]
user32.SetCursor.restype = wt.HCURSOR
user32.SetCapture.argtypes = [wt.HWND]
user32.SetCapture.restype = wt.HWND
user32.ReleaseCapture.argtypes = []
user32.ReleaseCapture.restype = wt.BOOL
user32.DestroyWindow.argtypes = [wt.HWND]
user32.DestroyWindow.restype = wt.BOOL
user32.PostQuitMessage.argtypes = [ctypes.c_int]
user32.PostQuitMessage.restype = None
user32.GetMessageW.argtypes = [ctypes.POINTER(MSG), wt.HWND, wt.UINT, wt.UINT]
user32.GetMessageW.restype = wt.BOOL
user32.TranslateMessage.argtypes = [ctypes.POINTER(MSG)]
user32.TranslateMessage.restype = wt.BOOL
user32.DispatchMessageW.argtypes = [ctypes.POINTER(MSG)]
user32.DispatchMessageW.restype = ctypes.c_ssize_t

kernel32.GetModuleHandleW.argtypes = [wt.LPCWSTR]
kernel32.GetModuleHandleW.restype = wt.HINSTANCE
kernel32.CreateMutexW.argtypes = [wt.LPVOID, wt.BOOL, wt.LPCWSTR]
kernel32.CreateMutexW.restype = wt.HANDLE
kernel32.GetLastError.argtypes = []
kernel32.GetLastError.restype = wt.DWORD

gdi32.CreateCompatibleDC.argtypes = [wt.HDC]
gdi32.CreateCompatibleDC.restype = wt.HDC
gdi32.CreateDIBSection.argtypes = [
    wt.HDC, ctypes.POINTER(BITMAPINFOHEADER), wt.UINT, ctypes.POINTER(ctypes.c_void_p), wt.HANDLE, wt.DWORD
]
gdi32.CreateDIBSection.restype = wt.HBITMAP
gdi32.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
gdi32.SelectObject.restype = wt.HGDIOBJ


def get_work_area():
    rect = wt.RECT()
    if user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(rect), 0):
        return rect.left, rect.top, rect.right, rect.bottom
    return 0, 0, max(1, user32.GetSystemMetrics(0)), max(1, user32.GetSystemMetrics(1))


def load_ui_font(size_px, bold=False):
    names = ['segoeuib.ttf' if bold else 'segoeui.ttf', 'arialbd.ttf' if bold else 'arial.ttf']
    for fn in names:
        try:
            return ImageFont.truetype(fn, size_px)
        except Exception:
            pass
    return ImageFont.load_default()


def ellipse_points(cx, cy, a, b, rot_rad, steps=64):
    cos_r = math.cos(rot_rad)
    sin_r = math.sin(rot_rad)
    pts = []
    for k in range(steps + 1):
        th = (2.0 * math.pi * k) / steps
        lx = a * math.cos(th)
        ly = b * math.sin(th)
        px = cx + lx * cos_r - ly * sin_r
        py = cy + lx * sin_r + ly * cos_r
        pts.append((px, py))
    return pts


def point_on_ellipse(cx, cy, a, b, rot_rad, theta):
    lx = a * math.cos(theta)
    ly = b * math.sin(theta)
    cos_r = math.cos(rot_rad)
    sin_r = math.sin(rot_rad)
    return (cx + lx * cos_r - ly * sin_r, cy + lx * sin_r + ly * cos_r)


class SiriOrbApp:
    def __init__(self):
        self.port = 4242
        self.state = 'idle'  # idle | listening | thinking | speaking | error
        self.visible = False
        self.topmost = True
        self.phase = 0.0
        self.dot_angle = 0.65
        self.accent_rgb = (34, 211, 238)
        self.transcript = ''
        self.mic_level = 0.0
        self.mic_bands = [0.0] * 9
        self.dragging = False
        self.drag_moved = False
        self.drag_start_cursor = (0, 0)
        self.drag_start_win = (0, 0)
        self.last_static_sig = None
        self.active_timer_ms = IDLE_TIMER_MS
        self.cmd_queue = queue.Queue()

        self.wx, self.wy = self._load_position()
        self.caption_font = load_ui_font(12, bold=False)

        # Precompute soft colorful Siri core+ring halo ONCE (zero blur during animation ticks!)
        self._build_cached_orb_layers()

        self.hinst = kernel32.GetModuleHandleW(None)
        self.hand_cursor = user32.LoadCursorW(None, ctypes.cast(IDC_HAND, wt.LPCWSTR))
        self.wnd_proc_ref = WNDPROC(self._wnd_proc)

        wc = WNDCLASSEXW()
        wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
        wc.lpfnWndProc = self.wnd_proc_ref
        wc.hInstance = self.hinst
        wc.hCursor = self.hand_cursor
        wc.lpszClassName = 'SigmaSiriOrbClass'
        user32.RegisterClassExW(ctypes.byref(wc))

        self.hwnd = user32.CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            'SigmaSiriOrbClass',
            'SIGMA Siri Orb',
            WS_POPUP,
            self.wx,
            self.wy,
            WIN_W,
            WIN_H,
            None,
            None,
            self.hinst,
            None,
        )

        self.screen_dc = user32.GetDC(None)
        self.mem_dc = gdi32.CreateCompatibleDC(self.screen_dc)
        bmi = BITMAPINFOHEADER()
        bmi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bmi.biWidth = WIN_W
        bmi.biHeight = -WIN_H
        bmi.biPlanes = 1
        bmi.biBitCount = 32
        bmi.biCompression = DIB_RGB_COLORS
        self.bits_ptr = ctypes.c_void_p()
        self.dib = gdi32.CreateDIBSection(self.mem_dc, ctypes.byref(bmi), DIB_RGB_COLORS, ctypes.byref(self.bits_ptr), None, 0)
        self.old_bmp = gdi32.SelectObject(self.mem_dc, self.dib)

        self.stdin_thread = threading.Thread(target=self._read_stdin, daemon=True)
        self.stdin_thread.start()
        self.poll_thread = threading.Thread(target=self._poll_server_state, daemon=True)
        self.poll_thread.start()

        user32.ShowWindow(self.hwnd, SW_HIDE)
        self._render_frame(force=True)
        user32.SetTimer(self.hwnd, 1, IDLE_TIMER_MS, None)

    def _default_position(self):
        wl, wt_y, wr, wb = get_work_area()
        dx = max(wl, wr - WIN_W - MARGIN_RIGHT)
        dy = max(wt_y, wb - WIN_H - MARGIN_BOTTOM)
        return dx, dy

    def _clamp_position(self, x, y):
        wl, wt_y, wr, wb = get_work_area()
        cx = max(wl - 20, min(wr - 48, int(x)))
        cy = max(wt_y - 20, min(wb - 48, int(y)))
        return cx, cy

    def _load_position(self):
        try:
            if os.path.exists(POS_FILE):
                with open(POS_FILE, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                if isinstance(data, dict) and 'x' in data and 'y' in data:
                    return self._clamp_position(data['x'], data['y'])
        except Exception:
            pass
        return self._default_position()

    def _save_position(self):
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            with open(POS_FILE, 'w', encoding='utf-8') as f:
                json.dump({'x': int(self.wx), 'y': int(self.wy), 'updatedAt': time.time()}, f)
        except Exception:
            pass

    def _clear_saved_position(self):
        try:
            if os.path.exists(POS_FILE):
                os.remove(POS_FILE)
        except Exception:
            pass

    def _sync_timer_rate(self):
        want_ms = IDLE_TIMER_MS if self.state == 'idle' else ACTIVE_TIMER_MS
        if want_ms != self.active_timer_ms:
            self.active_timer_ms = want_ms
            try:
                user32.SetTimer(self.hwnd, 1, want_ms, None)
            except Exception:
                pass

    def _build_cached_orb_layers(self):
        # Invisible alpha=1 hit target inside ring radius ONLY (0 card/box/border!)
        hit_layer = Image.new('RGBA', (WIN_W, WIN_H), (0, 0, 0, 0))
        hd = ImageDraw.Draw(hit_layer)
        hr = ORB_R + 6
        hd.ellipse((ORB_CX - hr, ORB_CY - hr, ORB_CX + hr, ORB_CY + hr), fill=(0, 0, 0, 1))
        self._hit_layer = hit_layer

        # Pre-blurred colorful Siri core aura cache by state (computed ONCE at startup)
        self._aura_cache = {}
        palettes = {
            'idle': ((34, 211, 238, 95), (217, 70, 239, 70), (224, 247, 255, 195)),
            'listening': ((34, 211, 238, 165), (236, 72, 153, 130), (240, 253, 255, 245)),
            'thinking': ((139, 92, 246, 170), (56, 189, 248, 135), (245, 243, 255, 240)),
            'speaking': ((45, 212, 191, 170), (168, 85, 247, 130), (236, 253, 245, 245)),
            'error': ((239, 68, 68, 175), (249, 115, 22, 135), (254, 226, 226, 245)),
        }
        for st, (c1, c2, c_core) in palettes.items():
            aura = self._hit_layer.copy()
            ad = ImageDraw.Draw(aura)
            # Soft multi-color Siri glow around small center core (no outer box!)
            r_outer = 24 if st == 'idle' else 28
            r_mid = 15 if st == 'idle' else 18
            ad.ellipse((ORB_CX - r_outer, ORB_CY - r_outer, ORB_CX + r_outer, ORB_CY + r_outer), fill=c1)
            ad.ellipse((ORB_CX - r_mid + 3, ORB_CY - r_mid - 2, ORB_CX + r_mid + 3, ORB_CY + r_mid - 2), fill=c2)
            aura = aura.filter(ImageFilter.GaussianBlur(radius=9))
            # Sharp bright core center
            core = Image.new('RGBA', (WIN_W, WIN_H), (0, 0, 0, 0))
            cd = ImageDraw.Draw(core)
            rc = 7 if st == 'idle' else 8
            cd.ellipse((ORB_CX - rc, ORB_CY - rc, ORB_CX + rc, ORB_CY + rc), fill=c1[:3] + (235,))
            cd.ellipse((ORB_CX - rc + 2, ORB_CY - rc + 2, ORB_CX + rc - 2, ORB_CY + rc - 2), fill=c_core)
            self._aura_cache[st] = Image.alpha_composite(aura, core)

    def _post_local(self, route):
        def worker():
            try:
                req = urllib.request.Request(
                    f'http://127.0.0.1:{self.port}{route}',
                    data=b'{}',
                    headers={'Content-Type': 'application/json'},
                    method='POST',
                )
                with urllib.request.urlopen(req, timeout=2):
                    pass
            except Exception:
                pass
        threading.Thread(target=worker, daemon=True).start()

    def _post_activate(self):
        self._post_local('/api/overlay/activate')

    def _show_context_menu(self, hwnd):
        menu = user32.CreatePopupMenu()
        if not menu:
            return
        try:
            label = 'Stop Listening' if self.state in ('listening', 'thinking', 'speaking') else 'Start Listening'
            user32.AppendMenuW(menu, MF_STRING, CMD_ACTIVATE, label)
            user32.AppendMenuW(menu, MF_STRING, CMD_RESET_POS, 'Reset to Bottom-Right')
            user32.AppendMenuW(menu, MF_STRING, CMD_HIDE_ORB, 'Hide')
            user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
            user32.AppendMenuW(menu, MF_STRING, CMD_CLOSE_SIGMA, 'Close SIGMA')
            pt = POINT()
            user32.GetCursorPos(ctypes.byref(pt))
            user32.SetForegroundWindow(hwnd)
            cmd_id = user32.TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON,
                pt.x,
                pt.y,
                0,
                hwnd,
                None,
            )
            if cmd_id == CMD_ACTIVATE:
                self._post_activate()
            elif cmd_id == CMD_RESET_POS:
                self._clear_saved_position()
                self.wx, self.wy = self._default_position()
                user32.SetWindowPos(self.hwnd, wt.HWND(HWND_TOPMOST if self.topmost else HWND_NOTOPMOST), self.wx, self.wy, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
            elif cmd_id == CMD_HIDE_ORB:
                self.visible = False
                user32.ShowWindow(self.hwnd, SW_HIDE)
            elif cmd_id == CMD_CLOSE_SIGMA:
                self.visible = False
                user32.ShowWindow(self.hwnd, SW_HIDE)
                self._post_local('/api/shutdown')
        finally:
            user32.DestroyMenu(menu)

    def _blit_layered(self):
        if not self.visible:
            return
        pt_dst = POINT(self.wx, self.wy)
        pt_src = POINT(0, 0)
        sz = SIZE(WIN_W, WIN_H)
        blend = BLENDFUNCTION(AC_SRC_OVER, 0, 255, AC_SRC_ALPHA)
        user32.UpdateLayeredWindow(
            self.hwnd,
            self.screen_dc,
            ctypes.byref(pt_dst),
            ctypes.byref(sz),
            self.mem_dc,
            ctypes.byref(pt_src),
            0,
            ctypes.byref(blend),
            ULW_ALPHA,
        )

    def _render_frame(self, force=False):
        st = self.state if self.state in ('idle', 'listening', 'thinking', 'speaking', 'error') else 'idle'
        static_sig = (st, self.transcript, self.accent_rgb)
        # Idle: render ONCE and stay completely still/paused (zero redraw churn on 8GB laptop!)
        if not force and st == 'idle' and self.last_static_sig == static_sig:
            return
        self.last_static_sig = static_sig

        t = self.phase
        lv = max(0.0, min(1.0, float(self.mic_level)))

        # Start from pre-blurred core glow + zero box/card background
        final_img = self._aura_cache[st].copy()

        # Pure thin tilted Orbit Rings rendered at 2x supersample for crisp SVG-like curves
        ss = 2
        rings_hi = Image.new('RGBA', (WIN_W * ss, WIN_H * ss), (0, 0, 0, 0))
        rd = ImageDraw.Draw(rings_hi)

        cx2, cy2 = ORB_CX * ss, ORB_CY * ss
        if st == 'listening':
            # Scale & tilt respond strictly to REAL mic level (no fake constant spinning when silent!)
            voice_boost = lv
            ring_scale = 1.0 + voice_boost * 0.18
            base_a = (ORB_R - 4) * ss * ring_scale
            base_b = 14.5 * ss * (1.0 + voice_boost * 0.25)
            ang1 = math.radians(-28.0 + (lv * 14.0 * math.sin(self.dot_angle)))
            ang2 = math.radians(28.0 - (lv * 14.0 * math.cos(self.dot_angle)))
            ang3 = math.radians(82.0)
            col1 = (34, 211, 238, min(255, int(195 + voice_boost * 60)))   # Cyan
            col2 = (236, 72, 153, min(255, int(175 + voice_boost * 75)))   # Pink
            col3 = (96, 165, 250, min(240, int(130 + voice_boost * 95)))   # Blue
            dot_col = (240, 253, 255, 255)
            dot_halo = (34, 211, 238, min(255, int(165 + voice_boost * 90)))
            dot_r = (3.4 + voice_boost * 1.4) * ss
            ring_w = 3 if voice_boost < 0.25 else 4
            dot_theta = self.dot_angle
        elif st == 'thinking':
            ring_scale = 1.04 + 0.04 * math.sin(t * 2.0)
            base_a = (ORB_R - 4) * ss * ring_scale
            base_b = 14.0 * ss
            ang1 = math.radians(-28.0) + t * 0.45
            ang2 = math.radians(28.0) - t * 0.35
            ang3 = math.radians(82.0) + t * 0.20
            col1 = (167, 139, 250, 225)  # Violet
            col2 = (56, 189, 248, 210)   # Cyan
            col3 = (244, 114, 182, 180)  # Pink
            dot_col = (245, 243, 255, 255)
            dot_halo = (167, 139, 250, 210)
            dot_r = 3.8 * ss
            ring_w = 3
            dot_theta = t * 1.85
        elif st == 'speaking':
            pulse = 0.5 + 0.5 * math.sin(t * 2.4)
            ring_scale = 1.02 + pulse * 0.10
            base_a = (ORB_R - 3) * ss * ring_scale
            base_b = 15.0 * ss * (1.0 + pulse * 0.14)
            ang1 = math.radians(-26.0) + 0.12 * math.sin(t * 1.4)
            ang2 = math.radians(26.0) - 0.12 * math.cos(t * 1.4)
            ang3 = math.radians(84.0)
            col1 = (45, 212, 191, 235)   # Teal
            col2 = (56, 189, 248, 215)   # Cyan
            col3 = (192, 132, 252, 185)  # Purple
            dot_col = (236, 253, 245, 255)
            dot_halo = (45, 212, 191, 220)
            dot_r = (3.6 + pulse * 0.8) * ss
            ring_w = 3
            dot_theta = t * 1.55
        elif st == 'error':
            base_a = (ORB_R - 5) * ss
            base_b = 14.0 * ss
            ang1 = math.radians(-28.0)
            ang2 = math.radians(28.0)
            ang3 = math.radians(82.0)
            col1 = (239, 68, 68, 235)
            col2 = (249, 115, 22, 205)
            col3 = (252, 165, 165, 145)
            dot_col = (254, 242, 242, 255)
            dot_halo = (239, 68, 68, 215)
            dot_r = 3.6 * ss
            ring_w = 3
            dot_theta = self.dot_angle
        else:  # idle: soft slow glow, thin tilted orbit rings still
            base_a = (ORB_R - 6) * ss
            base_b = 13.5 * ss
            ang1 = math.radians(-28.0)
            ang2 = math.radians(28.0)
            ang3 = math.radians(82.0)
            col1 = (56, 189, 248, 170)   # Soft Cyan
            col2 = (168, 85, 247, 140)   # Soft Violet
            col3 = (236, 72, 153, 105)   # Soft Pink
            dot_col = (224, 247, 255, 235)
            dot_halo = (56, 189, 248, 155)
            dot_r = 3.0 * ss
            ring_w = 2
            dot_theta = self.dot_angle

        # Draw 3 thin tilted orbit rings around central core
        for (ra, rb, ang, col) in (
            (base_a, base_b, ang1, col1),
            (base_a * 0.98, base_b * 1.04, ang2, col2),
            (base_a * 0.92, base_b * 0.96, ang3, col3),
        ):
            pts = ellipse_points(cx2, cy2, ra, rb, ang, steps=72)
            rd.line(pts, fill=col, width=ring_w, joint='curve')

        # Draw small glowing dot on Ring 1
        dx, dy = point_on_ellipse(cx2, cy2, base_a, base_b, ang1, dot_theta)
        hr2 = dot_r * 2.1
        rd.ellipse((dx - hr2, dy - hr2, dx + hr2, dy + hr2), fill=dot_halo)
        rd.ellipse((dx - dot_r, dy - dot_r, dx + dot_r, dy + dot_r), fill=dot_col)

        # In speaking/thinking states draw a tiny subtle second dot on Ring 2 so states look clearly distinct
        if st in ('thinking', 'speaking'):
            d2x, d2y = point_on_ellipse(cx2, cy2, base_a * 0.98, base_b * 1.04, ang2, -dot_theta + 2.1)
            r2 = dot_r * 0.78
            rd.ellipse((d2x - r2 * 1.8, d2y - r2 * 1.8, d2x + r2 * 1.8, d2y + r2 * 1.8), fill=col2[:3] + (165,))
            rd.ellipse((d2x - r2, d2y - r2, d2x + r2, d2y + r2), fill=(255, 255, 255, 240))

        rings_lo = rings_hi.resize((WIN_W, WIN_H), Image.BILINEAR)
        final_img = Image.alpha_composite(final_img, rings_lo)

        # Small floating live text ABOVE rings only while listening/thinking/speaking/error (ZERO card/box/pill behind it!)
        caption = str(self.transcript or '').strip()
        if not caption and st == 'listening':
            caption = 'Listening...'
        elif not caption and st == 'thinking':
            caption = 'Thinking...'
        elif not caption and st == 'speaking':
            caption = 'Speaking...'
        if st != 'idle' and caption:
            d = ImageDraw.Draw(final_img)
            display_txt = tamil_to_thanglish(caption)
            max_w = WIN_W - 12
            txt = display_txt
            while len(txt) > 1:
                tb = d.textbbox((0, 0), txt, font=self.caption_font)
                if (tb[2] - tb[0]) <= max_w:
                    break
                txt = txt[1:]
            if txt != display_txt:
                txt = '...' + txt.lstrip()
            tx_c = WIN_W // 2
            ty_c = 18
            txt_fill = (
                (252, 165, 165, 255) if st == 'error'
                else (167, 243, 208, 255) if st == 'speaking'
                else (221, 214, 254, 255) if st == 'thinking'
                else (224, 242, 254, 255)
            )
            # Soft shadow directly behind floating text — no box, no border, no pill!
            d.text((tx_c + 1, ty_c + 1), txt, font=self.caption_font, fill=(0, 0, 0, 210), anchor='mm')
            d.text((tx_c, ty_c), txt, font=self.caption_font, fill=txt_fill, anchor='mm')

        raw_bgra = final_img.convert('RGBa').tobytes('raw', 'BGRa')
        ctypes.memmove(self.bits_ptr, raw_bgra, len(raw_bgra))
        self._blit_layered()

    def _wnd_proc(self, hwnd, msg, wparam, lparam):
        if msg == WM_SETCURSOR:
            user32.SetCursor(self.hand_cursor)
            return 1

        if msg == WM_LBUTTONDOWN:
            pt = POINT()
            user32.GetCursorPos(ctypes.byref(pt))
            self.dragging = True
            self.drag_moved = False
            self.drag_start_cursor = (pt.x, pt.y)
            self.drag_start_win = (self.wx, self.wy)
            user32.SetCapture(hwnd)
            return 0

        if msg == WM_MOUSEMOVE and self.dragging:
            pt = POINT()
            user32.GetCursorPos(ctypes.byref(pt))
            dx = pt.x - self.drag_start_cursor[0]
            dy = pt.y - self.drag_start_cursor[1]
            if not self.drag_moved and math.hypot(dx, dy) > 6:
                self.drag_moved = True
            if self.drag_moved:
                self.wx, self.wy = self._clamp_position(self.drag_start_win[0] + dx, self.drag_start_win[1] + dy)
                user32.SetWindowPos(hwnd, wt.HWND(HWND_TOPMOST if self.topmost else HWND_NOTOPMOST), self.wx, self.wy, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
            return 0

        if msg == WM_LBUTTONUP and self.dragging:
            user32.ReleaseCapture()
            was_drag = self.drag_moved
            self.dragging = False
            self.drag_moved = False
            if was_drag:
                self._save_position()
            else:
                self._post_activate()
            return 0

        if msg == WM_RBUTTONUP:
            self._show_context_menu(hwnd)
            return 0

        if msg == WM_TIMER:
            self._drain_commands()
            if self.visible and self.state != 'idle':
                if self.state == 'listening':
                    # Move ONLY with real mic voice level, never spin fast on silence
                    if self.mic_level > 0.015:
                        self.dot_angle += 0.05 + float(self.mic_level) * 0.44
                        self._render_frame(force=True)
                else:
                    self.phase += 0.16 if self.state == 'thinking' else 0.13
                    self._render_frame(force=True)
            return 0

        if msg == WM_DESTROY:
            user32.PostQuitMessage(0)
            return 0

        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def _poll_server_state(self):
        last_sig = None
        while True:
            try:
                if self.visible and self.port:
                    url = f'http://127.0.0.1:{self.port}/api/orb/status'
                    with urllib.request.urlopen(url, timeout=0.6) as resp:
                        data = json.loads(resp.read().decode('utf-8'))
                    st = str(data.get('state') or 'idle').lower()
                    tx = str(data.get('transcript') or '').strip()
                    ac = str(data.get('accentColor') or '').strip()
                    ml = round(float(data.get('micLevel') or 0.0), 3)
                    raw_bands = data.get('micBands')
                    bands = tuple(round(float(x), 3) for x in raw_bands[:9]) if isinstance(raw_bands, list) else ()
                    sig = (st, tx, ac, ml if st == 'listening' else 0.0, bands if st == 'listening' else ())
                    if sig != last_sig:
                        last_sig = sig
                        self.cmd_queue.put({
                            'op': 'state',
                            'state': st,
                            'transcript': tx,
                            'micLevel': ml,
                            'micBands': list(bands),
                            **({'accent': ac} if ac else {})
                        })
            except Exception:
                pass
            time.sleep(0.18 if self.state != 'idle' else 0.45)

    def _read_stdin(self):
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                self.cmd_queue.put(json.loads(line))
            except Exception as err:
                sys.stdout.write(json.dumps({'ok': False, 'error': str(err)}) + '\n')
                sys.stdout.flush()
        self.cmd_queue.put({'op': 'quit'})

    def _drain_commands(self):
        try:
            while True:
                cmd = self.cmd_queue.get_nowait()
                res = self._handle_cmd(cmd)
                sys.stdout.write(json.dumps(res) + '\n')
                sys.stdout.flush()
        except queue.Empty:
            pass

    def _handle_cmd(self, cmd):
        op = str(cmd.get('op', '')).lower()
        if op == 'quit':
            user32.DestroyWindow(self.hwnd)
            return {'ok': True, 'op': 'quit'}

        if op == 'get':
            return {
                'ok': True,
                'visible': self.visible,
                'state': self.state,
                'x': self.wx,
                'y': self.wy,
                'hasSavedPos': os.path.exists(POS_FILE),
                'posFile': POS_FILE,
            }

        if op == 'reset_pos':
            self._clear_saved_position()
            self.wx, self.wy = self._default_position()
            if self.visible:
                user32.SetWindowPos(
                    self.hwnd,
                    wt.HWND(HWND_TOPMOST if self.topmost else HWND_NOTOPMOST),
                    self.wx,
                    self.wy,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE,
                )
            return {'ok': True, 'x': self.wx, 'y': self.wy, 'hasSavedPos': False}

        if op == 'show':
            if cmd.get('port'):
                self.port = int(cmd['port'])
            if cmd.get('accent'):
                self.accent_rgb = parse_hex_rgb(cmd.get('accent'), self.accent_rgb)
            self.topmost = bool(cmd.get('topmost', True))
            self.wx, self.wy = self._load_position()
            self.visible = True
            user32.ShowWindow(self.hwnd, SW_SHOWNA)
            user32.SetWindowPos(
                self.hwnd,
                wt.HWND(HWND_TOPMOST if self.topmost else HWND_NOTOPMOST),
                self.wx,
                self.wy,
                0,
                0,
                SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            )
            self._sync_timer_rate()
            self._render_frame(force=True)
            return {'ok': True, 'visible': True, 'x': self.wx, 'y': self.wy}

        if op == 'hide':
            self.visible = False
            user32.ShowWindow(self.hwnd, SW_HIDE)
            return {'ok': True, 'visible': False}

        if op == 'topmost':
            self.topmost = bool(cmd.get('topmost', True))
            if self.visible:
                user32.SetWindowPos(
                    self.hwnd,
                    wt.HWND(HWND_TOPMOST if self.topmost else HWND_NOTOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                )
            return {'ok': True, 'topmost': self.topmost}

        if op == 'state':
            st = str(cmd.get('state', 'idle')).lower()
            if st in ('idle', 'listening', 'thinking', 'speaking', 'error'):
                self.state = st
            if cmd.get('accent'):
                self.accent_rgb = parse_hex_rgb(cmd.get('accent'), self.accent_rgb)
            if 'transcript' in cmd:
                self.transcript = str(cmd.get('transcript') or '').strip()
            elif self.state == 'idle':
                self.transcript = ''
            if self.state == 'listening':
                if 'micLevel' in cmd:
                    try:
                        ml = max(0.0, min(1.0, float(cmd.get('micLevel') or 0.0)))
                        self.mic_level = ml
                        if ml > 0.015:
                            self.dot_angle += 0.05 + ml * 0.44
                    except Exception:
                        self.mic_level = 0.0
                if isinstance(cmd.get('micBands'), list) and len(cmd.get('micBands')) > 0:
                    vals = []
                    for v in cmd.get('micBands')[:9]:
                        try:
                            vals.append(max(0.0, min(1.0, float(v))))
                        except Exception:
                            vals.append(0.0)
                    while len(vals) < 9:
                        vals.append(0.0)
                    self.mic_bands = vals
            else:
                self.mic_level = 0.0
                self.mic_bands = [0.0] * 9
            self._sync_timer_rate()
            if self.visible:
                self._render_frame(force=True)
            return {'ok': True, 'state': self.state, 'transcript': self.transcript}

        return {'ok': False, 'error': f'Unknown op: {op}'}

    def run(self):
        msg = MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))


if __name__ == '__main__':
    _pill_mutex = kernel32.CreateMutexW(None, False, 'Local\\SigmaDynamicPillMutex')
    if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
        for _line in sys.stdin:
            if not _line.strip():
                continue
            sys.stdout.write(json.dumps({'ok': True, 'visible': True, 'delegated': True}) + '\n')
            sys.stdout.flush()
        sys.exit(0)
    SiriOrbApp().run()
