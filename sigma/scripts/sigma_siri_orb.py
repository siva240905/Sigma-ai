"""Transparent iPhone Siri-style glowing plasma Orb overlay (32-bit per-pixel alpha)."""

import ctypes
import ctypes.wintypes as wt
import json
import math
import queue
import sys
import threading
import time
import urllib.request
from PIL import Image, ImageChops, ImageDraw, ImageFilter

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

ORB_SIZE = 156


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

        _, _, wr, wb = get_work_area()
        self.wx = wr - ORB_SIZE - 26
        self.wy = wb - ORB_SIZE - 22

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
            ORB_SIZE,
            ORB_SIZE,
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
        bmi.biWidth = ORB_SIZE
        bmi.biHeight = -ORB_SIZE  # top-down DIB
        bmi.biPlanes = 1
        bmi.biBitCount = 32
        bmi.biCompression = DIB_RGB_COLORS
        self.bits_ptr = ctypes.c_void_p()
        self.dib = gdi32.CreateDIBSection(self.mem_dc, ctypes.byref(bmi), DIB_RGB_COLORS, ctypes.byref(self.bits_ptr), None, 0)
        self.old_bmp = gdi32.SelectObject(self.mem_dc, self.dib)

        self.stdin_thread = threading.Thread(target=self._read_stdin, daemon=True)
        self.stdin_thread.start()

        # Consume Windows STARTUPINFO.wShowWindow (e.g. SW_HIDE from Node windowsHide) cleanly,
        # render initial frame, and wait for 'show'.
        user32.ShowWindow(self.hwnd, SW_HIDE)
        self._render_frame()
        user32.SetTimer(self.hwnd, 1, 50, None)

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

    def _render_frame(self):
        size = ORB_SIZE
        cx = cy = size / 2.0
        t = self.phase

        # State-tuned animation dynamics & Siri gradient palettes
        if self.state == 'listening':
            base_r = size * 0.275 + math.sin(t * 2.4) * 3.8
            aura_alpha = 110
            ribbons = [
                (0.0, (34, 211, 238, 225), 0.36, 0.22),    # Cyan
                (1.6, (236, 72, 153, 210), 0.35, 0.20),    # Siri Magenta
                (3.1, (59, 130, 246, 220), 0.34, 0.22),    # Electric Blue
                (4.6, (251, 191, 36, 175), 0.30, 0.18),    # Warm Voice Pulse
            ]
        elif self.state == 'thinking':
            base_r = size * 0.255 + math.sin(t * 3.2) * 2.6
            aura_alpha = 98
            ribbons = [
                (0.0, (139, 92, 246, 230), 0.36, 0.21),    # Siri Violet
                (1.8, (56, 189, 248, 220), 0.34, 0.20),    # Sky Cyan
                (3.6, (236, 72, 153, 200), 0.33, 0.19),    # Pink
                (5.0, (167, 243, 208, 170), 0.28, 0.18),   # Bright Core
            ]
        elif self.state == 'speaking':
            pulse = math.sin(t * 3.8) * 3.4 + math.cos(t * 6.1) * 1.8
            base_r = size * 0.275 + pulse
            aura_alpha = 120
            ribbons = [
                (0.0, (45, 212, 191, 230), 0.37, 0.22),    # Teal Mint
                (1.5, (56, 189, 248, 225), 0.35, 0.21),    # Cyan
                (3.0, (168, 85, 247, 215), 0.34, 0.20),    # Purple
                (4.5, (244, 114, 182, 205), 0.32, 0.19),   # Rose Pink
            ]
        else:  # idle
            base_r = size * 0.245 + math.sin(t * 1.1) * 1.8
            aura_alpha = 74
            ribbons = [
                (0.0, (34, 211, 238, 205), 0.34, 0.20),    # Aqua Cyan
                (2.1, (99, 102, 241, 195), 0.33, 0.20),    # Indigo Blue
                (4.2, (217, 70, 239, 175), 0.31, 0.18),    # Siri Violet/Pink
            ]

        # 1. Soft transparent ambient outer aura (fades cleanly to zero alpha)
        canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        aura = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        ad = ImageDraw.Draw(aura)
        ar = base_r * 1.48
        ad.ellipse((cx - ar, cy - ar, cx + ar, cy + ar), fill=(56, 189, 248, aura_alpha))
        ar2 = base_r * 1.25
        ad.ellipse((cx - ar2, cy - ar2, cx + ar2, cy + ar2), fill=(168, 85, 247, int(aura_alpha * 0.85)))
        aura = aura.filter(ImageFilter.GaussianBlur(radius=14))
        canvas = Image.alpha_composite(canvas, aura)

        # 2. Translucent deep glass sphere base
        sphere = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        sd = ImageDraw.Draw(sphere)
        sd.ellipse((cx - base_r, cy - base_r, cx + base_r, cy + base_r), fill=(12, 22, 48, 190))

        # 3. Additive swirling Siri fluid lobes clipped softly inside the sphere
        lobe_layer = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        for idx, (offset, col, rx_mul, ry_mul) in enumerate(ribbons):
            ang = t * (0.9 + idx * 0.18) + offset
            ox = math.cos(ang) * base_r * 0.28
            oy = math.sin(ang * 1.25) * base_r * 0.28
            rx = base_r * (0.72 + 0.12 * math.sin(t * 1.4 + idx))
            ry = base_r * (0.48 + 0.10 * math.cos(t * 1.1 + idx))
            lobe = Image.new('RGBA', (size, size), (0, 0, 0, 0))
            ld = ImageDraw.Draw(lobe)
            ld.ellipse((cx + ox - rx, cy + oy - ry, cx + ox + rx, cy + oy + ry), fill=col)
            lobe = lobe.rotate(math.degrees(ang * 0.65), center=(cx, cy), resample=Image.BILINEAR)
            lobe_layer = ImageChops.lighter(lobe_layer, lobe)

        lobe_layer = lobe_layer.filter(ImageFilter.GaussianBlur(radius=7.5))

        # Mask fluid lobes neatly to a slightly feathered sphere boundary
        mask = Image.new('L', (size, size), 0)
        md = ImageDraw.Draw(mask)
        md.ellipse((cx - base_r, cy - base_r, cx + base_r, cy + base_r), fill=245)
        mask = mask.filter(ImageFilter.GaussianBlur(radius=2.2))

        sphere = Image.alpha_composite(sphere, Image.composite(lobe_layer, Image.new('RGBA', (size, size), (0, 0, 0, 0)), mask))

        # 4. Crisp Siri specular core highlight + luminous rim sheen
        glint = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        gd = ImageDraw.Draw(glint)
        gx = cx - base_r * 0.24 + math.cos(t * 0.8) * 3.0
        gy = cy - base_r * 0.26 + math.sin(t * 0.9) * 3.0
        gr = base_r * 0.34
        gd.ellipse((gx - gr, gy - gr, gx + gr, gy + gr), fill=(255, 255, 255, 130))
        gd.ellipse(
            (cx - base_r + 1.5, cy - base_r + 1.5, cx + base_r - 1.5, cy + base_r - 1.5),
            outline=(180, 244, 255, 140),
            width=2,
        )
        glint = glint.filter(ImageFilter.GaussianBlur(radius=2.5))
        sphere = Image.alpha_composite(sphere, glint)

        final_img = Image.alpha_composite(canvas, sphere)

        # Premultiply RGBA in native C and copy straight into Win32 DIB buffer
        raw_bgra = final_img.convert('RGBa').tobytes('raw', 'BGRa')
        ctypes.memmove(self.bits_ptr, raw_bgra, len(raw_bgra))

        if self.visible:
            pt_dst = POINT(self.wx, self.wy)
            pt_src = POINT(0, 0)
            sz = SIZE(size, size)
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
                step = 0.055 if self.state == 'idle' else 0.145 if self.state == 'thinking' else 0.115
                self.phase += step
                self._render_frame()
            return 0

        if msg == WM_DESTROY:
            user32.PostQuitMessage(0)
            return 0

        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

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
            self._render_frame()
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
            if self.visible:
                self._render_frame()
            return {'ok': True, 'state': self.state}

        return {'ok': False, 'error': f'Unknown op: {op}'}

    def run(self):
        msg = MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))


if __name__ == '__main__':
    SiriOrbApp().run()
