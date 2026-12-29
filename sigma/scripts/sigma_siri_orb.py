"""Matte-black Dynamic Island Pill overlay (32-bit per-pixel alpha, live date/time + Windows battery)."""

import ctypes
import ctypes.wintypes as wt
from datetime import datetime
import json
import math
import os
import queue
import sys
import threading
import time
import urllib.request
from PIL import Image, ImageDraw, ImageFont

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
CMD_HIDE_ORB = 102
CMD_CLOSE_SIGMA = 103
CMD_SETTINGS = 104

ULW_ALPHA = 0x00000002
AC_SRC_OVER = 0x00
AC_SRC_ALPHA = 0x01
DIB_RGB_COLORS = 0
IDC_HAND = 32649

PILL_W = 350
PILL_H_BASE = 40
PILL_H = 72  # Compact layered bitmap height; top bezel placement keeps app windows uncovered
SCALE = 2    # 2x supersampling for crisp anti-aliased pill & battery graphics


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
}
_TA_VOWELS = {'அ': 'a', 'ஆ': 'aa', 'இ': 'i', 'ஈ': 'ee', 'உ': 'u', 'ஊ': 'oo', 'எ': 'e', 'ஏ': 'e', 'ஐ': 'ai', 'ஒ': 'o', 'ஓ': 'o', 'ஔ': 'au'}
_TA_CONS = {'க': 'k', 'ங': 'ng', 'ச': 's', 'ஞ': 'nj', 'ட': 'd', 'ண': 'n', 'த': 'th', 'ந': 'n', 'ன': 'n', 'ப': 'p', 'ம': 'm', 'ய': 'y', 'ர': 'r', 'ல': 'l', 'வ': 'v', 'ழ': 'zh', 'ள': 'l', 'ற': 'r', 'ஜ': 'j', 'ஷ': 'sh', 'ஸ': 's', 'ஹ': 'h'}
_TA_MATRAS = {'\u0BBE': 'a', '\u0BBF': 'i', '\u0BC0': 'ee', '\u0BC1': 'u', '\u0BC2': 'oo', '\u0BC6': 'e', '\u0BC7': 'e', '\u0BC8': 'ai', '\u0BCA': 'o', '\u0BCB': 'o', '\u0BCC': 'au'}


def tamil_to_thanglish(text):
    s = str(text or '')
    if not any('\u0B80' <= ch <= '\u0BFF' for ch in s):
        return s
    import re
    def conv_word(m):
        w = m.group(0)
        if w in _TA_LOANWORDS:
            return _TA_LOANWORDS[w]
        units = []
        i = 0
        while i < len(w):
            ch = w[i]
            nxt = w[i + 1] if i + 1 < len(w) else ''
            if ch in _TA_VOWELS:
                units.append(('V', _TA_VOWELS[ch], False))
            elif ch in _TA_CONS:
                if nxt == '\u0BCD':
                    units.append((ch, '', True))
                    i += 1
                elif nxt in _TA_MATRAS:
                    units.append((ch, _TA_MATRAS[nxt], False))
                    i += 1
                else:
                    units.append((ch, 'a', False))
            i += 1
        out = []
        for idx, (b, v, pulli) in enumerate(units):
            if b == 'V':
                out.append(v)
                continue
            nxt_u = units[idx + 1] if idx + 1 < len(units) else None
            prv_u = units[idx - 1] if idx > 0 else None
            if pulli:
                if b == 'ங' and nxt_u and nxt_u[0] == 'க': out.append('ng')
                elif b == 'ஞ' and nxt_u and nxt_u[0] == 'ச': out.append('nj')
                elif b == 'ண' and nxt_u and nxt_u[0] == 'ட': out.append('nd')
                elif b == 'ந' and nxt_u and nxt_u[0] == 'த': out.append('ndh')
                elif b == 'ன' and nxt_u and nxt_u[0] == 'ற': out.append('ndr')
                elif b == 'ம' and nxt_u and nxt_u[0] == 'ப': out.append('mb')
                elif b == 'த' and nxt_u and nxt_u[0] == 'த': pass
                elif b == 'ச' and nxt_u and nxt_u[0] == 'ச': out.append('c')
                elif b in ('ற', 'ட') and nxt_u and nxt_u[0] == b: out.append('t')
                else: out.append(_TA_CONS.get(b, b))
                continue
            if prv_u and prv_u[2]:
                pb = prv_u[0]
                if (pb, b) in (('ங','க'),('ஞ','ச'),('ண','ட'),('ந','த'),('ன','ற'),('ம','ப')):
                    out.append(v); continue
                if pb == 'ச' and b == 'ச': out.append('h' + v); continue
                if pb == 'த' and b == 'த': out.append('th' + v); continue
                if pb == 'ற' and b == 'ற': out.append('r' + v); continue
                if pb == 'ட' and b == 'ட': out.append('t' + v); continue
                if pb in ('ண', 'ன') and b == 'ப': out.append('b' + v); continue
            c = _TA_CONS.get(b, b)
            if b == 'க' and idx > 0 and not (prv_u and prv_u[2]): c = 'g'
            elif b == 'ட' and idx == 0: c = 't'
            elif b == 'த': c = 'th' if (idx == 0 or (prv_u and prv_u[2])) else 'dh'
            out.append(c + v)
        return ''.join(out)
    return re.sub(r'[\u0B80-\u0BFF]+', conv_word, s)


class POINT(ctypes.Structure):
    _fields_ = [('x', ctypes.c_long), ('y', ctypes.c_long)]


class SIZE(ctypes.Structure):
    _fields_ = [('cx', ctypes.c_long), ('cy', ctypes.c_long)]


class BLENDFUNCTION(ctypes.Structure):
    _fields_ = [
        ('BlendOp', ctypes.c_ubyte),
        ('BlendFlags', ctypes.c_ubyte),
        ('SourceConstantAlpha', ctypes.c_ubyte),
        ('AlphaFormat', ctypes.c_ubyte),
    ]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ('biSize', wt.DWORD),
        ('biWidth', ctypes.c_long),
        ('biHeight', ctypes.c_long),
        ('biPlanes', wt.WORD),
        ('biBitCount', wt.WORD),
        ('biCompression', wt.DWORD),
        ('biSizeImage', wt.DWORD),
        ('biXPelsPerMeter', ctypes.c_long),
        ('biYPelsPerMeter', ctypes.c_long),
        ('biClrUsed', wt.DWORD),
        ('biClrImportant', wt.DWORD),
    ]


class SYSTEM_POWER_STATUS(ctypes.Structure):
    _fields_ = [
        ('ACLineStatus', ctypes.c_ubyte),
        ('BatteryFlag', ctypes.c_ubyte),
        ('BatteryLifePercent', ctypes.c_ubyte),
        ('SystemStatusFlag', ctypes.c_ubyte),
        ('BatteryLifeTime', wt.DWORD),
        ('BatteryFullLifeTime', wt.DWORD),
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
        ('hIcon', wt.HANDLE),
        ('hCursor', wt.HANDLE),
        ('hbrBackground', wt.HANDLE),
        ('lpszMenuName', wt.LPCWSTR),
        ('lpszClassName', wt.LPCWSTR),
        ('hIconSm', wt.HANDLE),
    ]


class MSG(ctypes.Structure):
    _fields_ = [
        ('hwnd', wt.HWND),
        ('message', wt.UINT),
        ('wParam', wt.WPARAM),
        ('lParam', wt.LPARAM),
        ('time', wt.DWORD),
        ('pt', POINT),
    ]


user32.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
user32.DefWindowProcW.restype = ctypes.c_ssize_t
user32.UpdateLayeredWindow.argtypes = [
    wt.HWND, wt.HDC, ctypes.POINTER(POINT), ctypes.POINTER(SIZE),
    wt.HDC, ctypes.POINTER(POINT), wt.COLORREF, ctypes.POINTER(BLENDFUNCTION), wt.DWORD
]
user32.UpdateLayeredWindow.restype = wt.BOOL
user32.SystemParametersInfoW.argtypes = [wt.UINT, wt.UINT, wt.LPVOID, wt.UINT]
user32.SystemParametersInfoW.restype = wt.BOOL
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetSystemMetrics.restype = ctypes.c_int
user32.LoadCursorW.argtypes = [wt.HINSTANCE, wt.LPCWSTR]
user32.LoadCursorW.restype = wt.HCURSOR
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
user32.SetTimer.argtypes = [wt.HWND, ctypes.c_size_t, wt.UINT, wt.LPVOID]
user32.SetTimer.restype = ctypes.c_size_t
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
kernel32.GetSystemPowerStatus.argtypes = [ctypes.POINTER(SYSTEM_POWER_STATUS)]
kernel32.GetSystemPowerStatus.restype = wt.BOOL
kernel32.CreateMutexW.argtypes = [wt.LPVOID, wt.BOOL, wt.LPCWSTR]
kernel32.CreateMutexW.restype = wt.HANDLE
kernel32.GetLastError.argtypes = []
kernel32.GetLastError.restype = wt.DWORD

ERROR_ALREADY_EXISTS = 183

gdi32.CreateCompatibleDC.argtypes = [wt.HDC]
gdi32.CreateCompatibleDC.restype = wt.HDC
gdi32.CreateDIBSection.argtypes = [wt.HDC, ctypes.POINTER(BITMAPINFOHEADER), wt.UINT, ctypes.POINTER(ctypes.c_void_p), wt.HANDLE, wt.DWORD]
gdi32.CreateDIBSection.restype = wt.HBITMAP
gdi32.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
gdi32.SelectObject.restype = wt.HGDIOBJ


def get_work_area():
    rect = wt.RECT()
    if user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(rect), 0):  # SPI_GETWORKAREA
        return rect.left, rect.top, rect.right, rect.bottom
    return 0, 0, max(1, user32.GetSystemMetrics(0)), max(1, user32.GetSystemMetrics(1))


def load_pill_font(px_size, prefer_tamil=False):
    candidates = (
        [
            r'C:\Windows\Fonts\Nirmala.ttc',
            r'C:\Windows\Fonts\seguisb.ttf',
            r'C:\Windows\Fonts\segoeui.ttf',
            r'C:\Windows\Fonts\arial.ttf',
        ]
        if prefer_tamil
        else [
            r'C:\Windows\Fonts\seguisb.ttf',
            r'C:\Windows\Fonts\segoeui.ttf',
            r'C:\Windows\Fonts\arialbd.ttf',
            r'C:\Windows\Fonts\arial.ttf',
        ]
    )
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, px_size)
            except Exception:
                pass
    return ImageFont.load_default()


def read_windows_battery():
    sps = SYSTEM_POWER_STATUS()
    if kernel32.GetSystemPowerStatus(ctypes.byref(sps)):
        if sps.BatteryFlag != 128 and sps.BatteryLifePercent <= 100:
            return int(sps.BatteryLifePercent), bool(sps.ACLineStatus == 1)
    return 100, False


def format_pill_clock():
    now = datetime.now()
    hour12 = now.hour % 12 or 12
    ampm = 'PM' if now.hour >= 12 else 'AM'
    return f'{now.strftime("%a")} {now.day} \u00B7 {hour12}:{now.minute:02d} {ampm}'


class SiriOrbApp:
    def __init__(self):
        self.port = 4242
        self.state = 'idle'  # idle | listening | thinking | speaking
        self.visible = False
        self.topmost = True
        self.phase = 0.0
        self.dragging = False
        self.drag_moved = False
        self.drag_start_cursor = (0, 0)
        self.drag_start_win = (0, 0)
        self.cmd_queue = queue.Queue()
        self.font = load_pill_font(12 * SCALE)
        self.sigma_font = load_pill_font(15 * SCALE)
        self.transcript_font = load_pill_font(11 * SCALE, prefer_tamil=True)
        self.accent_rgb = (34, 211, 238)
        self.transcript = ''
        self.mic_level = 0.0
        self.mic_bands = [0.0] * 13
        self.last_battery = 100
        self.last_charging = False
        self.last_battery_check = 0.0
        self.last_idle_key = None

        wl, wt_top, wr, _ = get_work_area()
        self.wx = wl + (wr - wl - PILL_W) // 2
        self.wy = wt_top + 4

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
            'SIGMA Island',
            WS_POPUP,
            self.wx,
            self.wy,
            PILL_W,
            PILL_H,
            None,
            None,
            self.hinst,
            None,
        )

        # Reusable 32-bit DIB section for fast UpdateLayeredWindow blits
        self.screen_dc = user32.GetDC(None)
        self.mem_dc = gdi32.CreateCompatibleDC(self.screen_dc)
        bmi = BITMAPINFOHEADER()
        bmi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bmi.biWidth = PILL_W
        bmi.biHeight = -PILL_H  # top-down DIB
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

        # Consume Windows STARTUPINFO.wShowWindow (e.g. SW_HIDE from Node windowsHide) cleanly,
        # render initial frame, and wait for 'show'.
        user32.ShowWindow(self.hwnd, SW_HIDE)
        self._render_frame(force=True)
        user32.SetTimer(self.hwnd, 1, 60, None)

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
            user32.AppendMenuW(menu, MF_STRING, CMD_ACTIVATE, 'Activate Voice (Listen)')
            user32.AppendMenuW(menu, MF_STRING, CMD_SETTINGS, 'Settings (Notify & Gmail)')
            user32.AppendMenuW(menu, MF_STRING, CMD_HIDE_ORB, 'Hide Sigma Bar')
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
            elif cmd_id == CMD_SETTINGS:
                try:
                    import webbrowser
                    webbrowser.open(f'http://127.0.0.1:{self.port}/settings')
                except Exception:
                    pass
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
        sz = SIZE(PILL_W, PILL_H)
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
        now_s = time.monotonic()
        if now_s - self.last_battery_check >= 3.0 or force:
            self.last_battery, self.last_charging = read_windows_battery()
            self.last_battery_check = now_s

        clock_str = format_pill_clock()
        idle_key = (self.state, clock_str, self.last_battery, self.accent_rgb, self.transcript)
        if not force and self.state == 'idle' and not self.transcript and self.last_idle_key == idle_key:
            return
        self.last_idle_key = idle_key

        show_drawer = (self.state == 'listening') or bool(self.transcript)
        w, h = PILL_W * SCALE, PILL_H * SCALE
        cur_h = (PILL_H if show_drawer else PILL_H_BASE) * SCALE
        pad = 4 * SCALE
        pill_rect = (pad, pad, w - pad, cur_h - pad)
        radius = (PILL_H_BASE * SCALE - pad * 2) // 2

        img = Image.new('RGBA', (w, h), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)

        active = self.state != 'idle'
        pulse = 0.55 + 0.45 * math.sin(self.phase) if active else 0.0
        if self.state == 'listening':
            state_rgb = (56, 189, 248)     # Blue = listening
            pill_fill = (4, 14, 24, 252)
            border_col = (*state_rgb, int(155 + pulse * 95))
            border_w = max(2, int(1.9 * SCALE))
        elif self.state == 'thinking':
            state_rgb = (167, 139, 250)    # Violet = thinking
            pill_fill = (12, 8, 22, 252)
            border_col = (*state_rgb, int(155 + pulse * 95))
            border_w = max(2, int(1.9 * SCALE))
        elif self.state == 'speaking':
            state_rgb = (52, 211, 153)     # Green = speaking
            pill_fill = (4, 18, 12, 252)
            border_col = (*state_rgb, int(155 + pulse * 95))
            border_w = max(2, int(1.9 * SCALE))
        else:
            state_rgb = self.accent_rgb     # Black = off / sleep
            pill_fill = (0, 0, 0, 252)
            border_col = (74, 82, 92, 120)
            border_w = max(2, int(1.3 * SCALE))

        ar, ag, ab = state_rgb

        # Pill capsule with distinct state colors (Blue=listen, Violet=think, Green=speak, Black=idle/sleep)
        d.rounded_rectangle(
            pill_rect,
            radius=radius,
            fill=pill_fill,
            outline=border_col,
            width=border_w,
        )

        cy = (PILL_H_BASE * SCALE) // 2
        sigma_x = pad + 12 * SCALE
        sigma_alpha = int(205 + 50 * pulse) if active else 255
        # Soft accent glow halo behind Σ + crisp foreground Σ
        d.text((sigma_x, cy), '\u03A3', font=self.sigma_font, fill=(ar, ag, ab, 95), anchor='lm')
        d.text((sigma_x, cy), '\u03A3', font=self.sigma_font, fill=(ar, ag, ab, sigma_alpha), anchor='lm')
        sigma_box = d.textbbox((sigma_x, cy), '\u03A3', font=self.sigma_font, anchor='lm')

        left_x = sigma_box[2] + 9 * SCALE
        d.text((left_x, cy), clock_str, font=self.font, fill=(255, 255, 255, 255), anchor='lm')
        clk_box = d.textbbox((left_x, cy), clock_str, font=self.font, anchor='lm')

        # Right side: outlined horizontal rounded battery + numeric percentage
        pct_text = str(self.last_battery)
        right_edge = w - pad - 12 * SCALE
        bbox = d.textbbox((0, 0), pct_text, font=self.font)
        pct_w = max(1, bbox[2] - bbox[0])
        d.text((right_edge, cy), pct_text, font=self.font, fill=(255, 255, 255, 255), anchor='rm')

        bat_w = 19 * SCALE
        bat_h = 10 * SCALE
        bat_x1 = right_edge - pct_w - 6 * SCALE - 2 * SCALE
        bat_x0 = bat_x1 - bat_w
        bat_y0 = cy - bat_h // 2
        bat_y1 = bat_y0 + bat_h

        d.rounded_rectangle(
            (bat_x0, bat_y0, bat_x1, bat_y1),
            radius=3 * SCALE,
            fill=(16, 18, 22, 235),
        )

        fill_w = max(3 * SCALE, int(round(bat_w * (self.last_battery / 100.0))))
        fill_layer = Image.new('RGBA', (w, h), (0, 0, 0, 0))
        fd = ImageDraw.Draw(fill_layer)
        fd.rectangle((bat_x0, bat_y0, bat_x0 + fill_w, bat_y1), fill=(255, 255, 255, 255))

        bat_mask = Image.new('L', (w, h), 0)
        md = ImageDraw.Draw(bat_mask)
        md.rounded_rectangle((bat_x0, bat_y0, bat_x1, bat_y1), radius=3 * SCALE, fill=255)
        img = Image.alpha_composite(img, Image.composite(fill_layer, Image.new('RGBA', (w, h), (0, 0, 0, 0)), bat_mask))

        d2 = ImageDraw.Draw(img)
        d2.rounded_rectangle(
            (bat_x0, bat_y0, bat_x1, bat_y1),
            radius=3 * SCALE,
            outline=(255, 255, 255, 190),
            width=max(2, int(1.1 * SCALE)),
        )
        nub_w = 2 * SCALE
        nub_h = 5 * SCALE
        nub_x0 = bat_x1 + 2 * SCALE
        nub_y0 = cy - nub_h // 2
        d2.rounded_rectangle(
            (nub_x0, nub_y0, nub_x0 + nub_w, nub_y0 + nub_h),
            radius=1 * SCALE,
            fill=(255, 255, 255, 190),
        )

        # Middle 13-bar waveform equalizer matching .pill-wave
        wave_weights = [0.24, 0.36, 0.56, 0.82, 1.00, 0.72, 0.44, 0.72, 1.00, 0.82, 0.56, 0.36, 0.24]
        n_bars = len(wave_weights)
        bar_w = max(2, int(2.0 * SCALE))
        bar_gap = int(2.2 * SCALE)
        total_wave_w = n_bars * bar_w + (n_bars - 1) * bar_gap
        wave_space_left = clk_box[2] + 7 * SCALE
        wave_space_right = bat_x0 - 7 * SCALE
        wave_x0 = wave_space_left + ((wave_space_right - wave_space_left) - total_wave_w) // 2
        max_bar_h = 15 * SCALE

        for idx, wt_base in enumerate(wave_weights):
            if self.state == 'listening':
                lv = max(0.0, min(1.0, float(self.mic_level)))
                band = max(0.0, min(1.0, float(self.mic_bands[idx]))) if idx < len(self.mic_bands) else 0.0
                real_energy = band if band > 0.01 else (lv * (0.45 + 0.55 * wt_base))
                amp = min(1.0, max(0.14, 0.14 + real_energy * 0.86))
                bar_col = (ar, ag, ab, 255 if real_energy > 0.04 else 135)
            elif self.state == 'speaking':
                mod = 0.45 + 0.65 * abs(math.sin(self.phase * 1.45 + idx * 0.68))
                amp = min(1.0, max(0.22, wt_base * mod + 0.12))
                bar_col = (ar, ag, ab, 255)
            elif self.state == 'thinking':
                ripple = 0.35 + 0.65 * max(0.0, math.sin(self.phase * 1.5 - idx * 0.5))
                amp = min(1.0, max(0.22, 0.24 + 0.76 * ripple * wt_base))
                bar_col = (ar, ag, ab, 240)
            else:
                amp = wt_base * 0.65
                bar_col = (255, 255, 255, 240)

            bh = max(bar_w, int(round(max_bar_h * amp)))
            bx0 = wave_x0 + idx * (bar_w + bar_gap)
            by0 = cy - bh // 2
            d2.rounded_rectangle(
                (bx0, by0, bx0 + bar_w, by0 + bh),
                radius=bar_w // 2,
                fill=bar_col,
            )

        # Expandable row 2 (.pill-live): live state badge + transcript / reply
        if show_drawer:
            default_map = {
                'listening': 'கேக்குறேன் bro',
                'thinking': 'யோசிக்கிறேன் bro...',
                'speaking': 'பேசுறேன் bro...'
            }
            live_text = str(self.transcript or '').strip() or default_map.get(self.state, '')
            live_cy = (PILL_H_BASE + (PILL_H - PILL_H_BASE) // 2 - 2) * SCALE
            max_text_w = w - 2 * pad - 44 * SCALE
            txt = live_text
            while len(txt) > 1:
                tb = d2.textbbox((0, 0), txt, font=self.transcript_font)
                if (tb[2] - tb[0]) <= max_text_w:
                    break
                txt = txt[1:]
            if txt != live_text:
                txt = '...' + txt.lstrip()
            if txt:
                d2.text((w // 2, live_cy), txt, font=self.transcript_font, fill=(223, 244, 255, 255), anchor='mm')

        final_img = img.resize((PILL_W, PILL_H), Image.Resampling.LANCZOS)
        raw_bgra = final_img.convert('RGBa').tobytes('raw', 'BGRa')
        ctypes.memmove(self.bits_ptr, raw_bgra, len(raw_bgra))
        self._blit_layered()
        return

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
                self.wx = self.drag_start_win[0] + dx
                self.wy = self.drag_start_win[1] + dy
                user32.SetWindowPos(hwnd, wt.HWND(HWND_TOPMOST if self.topmost else HWND_NOTOPMOST), self.wx, self.wy, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE)
            return 0

        if msg == WM_LBUTTONUP and self.dragging:
            user32.ReleaseCapture()
            was_drag = self.drag_moved
            self.dragging = False
            self.drag_moved = False
            if not was_drag:
                self._post_activate()
            return 0

        if msg == WM_RBUTTONUP:
            self._show_context_menu(hwnd)
            return 0

        if msg == WM_TIMER:
            self._drain_commands()
            if self.visible:
                if self.state != 'idle':
                    step = 0.22 if self.state == 'thinking' else 0.16
                    self.phase += step
                    self._render_frame(force=True)
                else:
                    self._render_frame(force=False)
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
                    bands = tuple(round(float(x), 3) for x in raw_bands[:13]) if isinstance(raw_bands, list) else ()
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
            time.sleep(0.065 if self.state == 'listening' else 0.22)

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
            return {'ok': True, 'visible': self.visible, 'state': self.state, 'x': self.wx, 'y': self.wy}

        if op == 'show':
            if cmd.get('port'):
                self.port = int(cmd['port'])
            if cmd.get('accent'):
                self.accent_rgb = parse_hex_rgb(cmd.get('accent'), self.accent_rgb)
            self.topmost = bool(cmd.get('topmost', True))
            self.visible = True
            user32.ShowWindow(self.hwnd, SW_SHOWNA)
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
            if st in ('idle', 'listening', 'thinking', 'speaking'):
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
                        self.mic_level = max(0.0, min(1.0, float(cmd.get('micLevel') or 0.0)))
                    except Exception:
                        self.mic_level = 0.0
                if isinstance(cmd.get('micBands'), list) and len(cmd.get('micBands')) > 0:
                    vals = []
                    for v in cmd.get('micBands')[:13]:
                        try:
                            vals.append(max(0.0, min(1.0, float(v))))
                        except Exception:
                            vals.append(0.0)
                    while len(vals) < 13:
                        vals.append(0.0)
                    self.mic_bands = vals
            else:
                self.mic_level = 0.0
                self.mic_bands = [0.0] * 13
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
    # Enforce single visible pill across server.js, cli.js, and tray launches
    _pill_mutex = kernel32.CreateMutexW(None, False, 'Local\\SigmaDynamicPillMutex')
    if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
        # Proxy stdin cleanly without creating a second window
        for _line in sys.stdin:
            if not _line.strip():
                continue
            sys.stdout.write(json.dumps({'ok': True, 'visible': True, 'delegated': True}) + '\n')
            sys.stdout.flush()
        sys.exit(0)
    SiriOrbApp().run()
