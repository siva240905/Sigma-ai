"""Transparent Siri-style glowing floating Sigma Orb overlay (32-bit per-pixel alpha, lightweight 8GB RAM)."""

import ctypes
import ctypes.wintypes as wt
import json
import math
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
CMD_HIDE_ORB = 102
CMD_CLOSE_SIGMA = 103

ULW_ALPHA = 0x00000002
AC_SRC_OVER = 0x00
AC_SRC_ALPHA = 0x01
DIB_RGB_COLORS = 0
IDC_HAND = 32649
ERROR_ALREADY_EXISTS = 183

# Compact window: optional live caption above orb + floating Siri-style glowing orb bottom-centre
WIN_W = 280
WIN_H = 166
ORB_R = 42
ORB_CX = WIN_W // 2
ORB_CY = WIN_H - 54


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
                if (pb, b) in (('ங', 'க'), ('ஞ', 'ச'), ('ண', 'ட'), ('ந', 'த'), ('ன', 'ற'), ('ம', 'ப')):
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


class SiriOrbApp:
    def __init__(self):
        self.port = 4242
        self.state = 'idle'  # idle | listening | thinking | speaking | error
        self.visible = False
        self.topmost = True
        self.phase = 0.0
        self.accent_rgb = (34, 211, 238)
        self.transcript = ''
        self.mic_level = 0.0
        self.mic_bands = [0.0] * 9
        self.dragging = False
        self.drag_moved = False
        self.drag_start_cursor = (0, 0)
        self.drag_start_win = (0, 0)
        self.last_static_sig = None
        self.cmd_queue = queue.Queue()

        # Bottom-centre default placement
        wl, _wt, wr, wb = get_work_area()
        self.wx = wl + (wr - wl - WIN_W) // 2
        self.wy = wb - WIN_H - 10

        self.caption_font = load_ui_font(12, bold=False)
        self.sigma_font = load_ui_font(22, bold=True)

        # Precompute soft outer aura + sphere alpha mask ONCE (zero GaussianBlur per animation tick!)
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
        user32.SetTimer(self.hwnd, 1, 80, None)  # ~12.5fps only while active; paused completely when idle

    def _build_cached_orb_layers(self):
        # Soft blurred halo cache by state
        self._aura_cache = {}
        palettes = {
            'idle': ((34, 211, 238, 72), (99, 102, 241, 64)),
            'listening': ((34, 211, 238, 125), (236, 72, 153, 95)),
            'thinking': ((139, 92, 246, 125), (56, 189, 248, 95)),
            'speaking': ((45, 212, 191, 130), (168, 85, 247, 95)),
            'error': ((239, 68, 68, 130), (249, 115, 22, 85)),
        }
        for st, (c1, c2) in palettes.items():
            aura = Image.new('RGBA', (WIN_W, WIN_H), (0, 0, 0, 0))
            ad = ImageDraw.Draw(aura)
            ar1 = ORB_R * 1.44
            ar2 = ORB_R * 1.20
            ad.ellipse((ORB_CX - ar1, ORB_CY - ar1, ORB_CX + ar1, ORB_CY + ar1), fill=c1)
            ad.ellipse((ORB_CX - ar2, ORB_CY - ar2, ORB_CX + ar2, ORB_CY + ar2), fill=c2)
            self._aura_cache[st] = aura.filter(ImageFilter.GaussianBlur(radius=12))

        # Circular feathered sphere mask + specular glint overlay (computed once!)
        mask = Image.new('L', (WIN_W, WIN_H), 0)
        md = ImageDraw.Draw(mask)
        md.ellipse((ORB_CX - ORB_R, ORB_CY - ORB_R, ORB_CX + ORB_R, ORB_CY + ORB_R), fill=250)
        self._orb_mask = mask.filter(ImageFilter.GaussianBlur(radius=1.5))

        self._zero_rgba = Image.new('RGBA', (WIN_W, WIN_H), (0, 0, 0, 0))

        base_sphere = Image.new('RGBA', (WIN_W, WIN_H), (0, 0, 0, 0))
        sd = ImageDraw.Draw(base_sphere)
        sd.ellipse((ORB_CX - ORB_R, ORB_CY - ORB_R, ORB_CX + ORB_R, ORB_CY + ORB_R), fill=(10, 18, 40, 215))
        self._base_sphere = base_sphere

        glint = Image.new('RGBA', (WIN_W, WIN_H), (0, 0, 0, 0))
        gd = ImageDraw.Draw(glint)
        gx, gy, gr = ORB_CX - ORB_R * 0.28, ORB_CY - ORB_R * 0.30, ORB_R * 0.32
        gd.ellipse((gx - gr, gy - gr, gx + gr, gy + gr), fill=(255, 255, 255, 92))
        gd.ellipse((ORB_CX - ORB_R + 1, ORB_CY - ORB_R + 1, ORB_CX + ORB_R - 1, ORB_CY + ORB_R - 1), outline=(186, 244, 255, 130), width=2)
        self._glint = glint.filter(ImageFilter.GaussianBlur(radius=1.8))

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
            user32.AppendMenuW(menu, MF_STRING, CMD_HIDE_ORB, 'Hide Orb')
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
        if not force and st == 'idle' and not self.transcript and self.last_static_sig == static_sig:
            return
        self.last_static_sig = static_sig

        t = self.phase
        lv = max(0.0, min(1.0, float(self.mic_level)))

        # Composite pre-blurred aura + glass base sphere
        canvas = self._aura_cache[st].copy()
        sphere = self._base_sphere.copy()

        # Siri-style plasma ribbons (fast direct alpha drawing without heavy blur)
        if st == 'listening':
            speed = 1.15 + lv * 1.6
            ribbons = [
                (0.0, (34, 211, 238, 175)),   # Cyan
                (1.8, (236, 72, 153, 155)),   # Magenta
                (3.6, (59, 130, 246, 165)),   # Electric Blue
            ]
        elif st == 'thinking':
            speed = 1.7
            ribbons = [
                (0.0, (139, 92, 246, 185)),   # Violet
                (2.0, (56, 189, 248, 170)),   # Cyan
                (4.0, (236, 72, 153, 155)),   # Pink
            ]
        elif st == 'speaking':
            speed = 1.6
            ribbons = [
                (0.0, (45, 212, 191, 185)),   # Teal
                (1.9, (56, 189, 248, 175)),   # Cyan
                (3.9, (168, 85, 247, 165)),   # Purple
            ]
        elif st == 'error':
            speed = 1.2
            ribbons = [
                (0.0, (239, 68, 68, 195)),    # Red
                (2.5, (249, 115, 22, 165)),   # Amber
            ]
        else:  # idle (soft static glow)
            speed = 0.0
            ribbons = [
                (0.0, (34, 211, 238, 145)),
                (2.1, (99, 102, 241, 135)),
                (4.2, (217, 70, 239, 115)),
            ]

        lobe_layer = Image.new('RGBA', (WIN_W, WIN_H), (0, 0, 0, 0))
        for idx, (offset, col) in enumerate(ribbons):
            ang = t * speed + offset
            amp_mul = 0.25 if st != 'listening' else (0.18 + lv * 0.16)
            ox = math.cos(ang) * ORB_R * amp_mul
            oy = math.sin(ang * 1.25) * ORB_R * amp_mul
            rx = ORB_R * (0.70 + (0.10 * lv if st == 'listening' else 0.08 * math.sin(t + idx)))
            ry = ORB_R * (0.48 + (0.10 * lv if st == 'listening' else 0.08 * math.cos(t + idx)))
            lobe = Image.new('RGBA', (WIN_W, WIN_H), (0, 0, 0, 0))
            ld = ImageDraw.Draw(lobe)
            ld.ellipse((ORB_CX + ox - rx, ORB_CY + oy - ry, ORB_CX + ox + rx, ORB_CY + oy + ry), fill=col)
            lobe_layer = ImageChops.lighter(lobe_layer, lobe)

        sphere = Image.alpha_composite(sphere, Image.composite(lobe_layer, self._zero_rgba, self._orb_mask))
        sphere = Image.alpha_composite(sphere, self._glint)
        final_img = Image.alpha_composite(canvas, sphere)

        d = ImageDraw.Draw(final_img)

        # Centered Sigma emblem inside the orb (higher when listening/speaking wave is active)
        sigma_y = ORB_CY - 8 if st in ('listening', 'speaking') else ORB_CY
        d.text((ORB_CX, sigma_y), '\u03A3', font=self.sigma_font, fill=(245, 252, 255, 240), anchor='mm')

        # Reactive wave inside lower orb ONLY while active (strictly driven by real mic_level in listening!)
        if st in ('listening', 'speaking', 'thinking'):
            weights = [0.35, 0.55, 0.78, 0.95, 1.0, 0.95, 0.78, 0.55, 0.35]
            n_bars = len(weights)
            bw, gap = 3, 3
            total_w = n_bars * bw + (n_bars - 1) * gap
            bx_start = ORB_CX - total_w // 2
            wy_center = ORB_CY + 16
            max_h = 18
            for i, w_base in enumerate(weights):
                if st == 'listening':
                    band_val = float(self.mic_bands[i]) if i < len(self.mic_bands) else lv
                    real_lv = max(band_val, lv * w_base)
                    amp = 0.14 + min(1.0, real_lv) * 0.86
                    col = (186, 244, 255, 250 if real_lv > 0.04 else 145)
                elif st == 'speaking':
                    mod = 0.40 + 0.60 * abs(math.sin(t * 2.2 + i * 0.7))
                    amp = min(1.0, 0.22 + w_base * mod * 0.78)
                    col = (167, 243, 208, 245)
                else:
                    ripple = 0.30 + 0.70 * max(0.0, math.sin(t * 2.0 - i * 0.55))
                    amp = 0.20 + ripple * 0.65
                    col = (221, 214, 254, 235)
                bh = max(3, int(round(max_h * amp)))
                bx = bx_start + i * (bw + gap)
                d.rounded_rectangle((bx, wy_center - bh // 2, bx + bw, wy_center + bh // 2), radius=1, fill=col)

        # Small floating live text bubble ABOVE orb only while listening/thinking/speaking/error
        caption = str(self.transcript or '').strip()
        if not caption and st == 'listening':
            caption = 'Listening...'
        elif not caption and st == 'thinking':
            caption = 'Thinking...'
        elif not caption and st == 'speaking':
            caption = 'Speaking...'
        if (st != 'idle' or caption) and caption:
            display_txt = tamil_to_thanglish(caption)
            max_w = WIN_W - 36
            txt = display_txt
            while len(txt) > 1:
                tb = d.textbbox((0, 0), txt, font=self.caption_font)
                if (tb[2] - tb[0]) <= max_w:
                    break
                txt = txt[1:]
            if txt != display_txt:
                txt = '...' + txt.lstrip()
            tb = d.textbbox((0, 0), txt, font=self.caption_font)
            tw = max(44, (tb[2] - tb[0]) + 22)
            x0 = max(6, (WIN_W - tw) // 2)
            x1 = min(WIN_W - 6, x0 + tw)
            y0, y1 = 10, 38
            border_c = (
                (239, 68, 68, 210) if st == 'error'
                else (52, 211, 153, 200) if st == 'speaking'
                else (167, 139, 250, 200) if st == 'thinking'
                else (56, 189, 248, 200)
            )
            d.rounded_rectangle((x0, y0, x1, y1), radius=14, fill=(10, 14, 24, 228), outline=border_c, width=1)
            d.text((WIN_W // 2, (y0 + y1) // 2), txt, font=self.caption_font, fill=(241, 245, 249, 255), anchor='mm')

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
            # Pause animation & skip redraw when idle so 8GB laptop stays lag-free!
            if self.visible and self.state != 'idle':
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
            time.sleep(0.20 if self.state != 'idle' else 0.45)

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
                        self.mic_level = max(0.0, min(1.0, float(cmd.get('micLevel') or 0.0)))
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
