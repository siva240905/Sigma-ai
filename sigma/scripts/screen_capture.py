import base64
import ctypes
import ctypes.wintypes as wt
import io
import json
import os
import sys
from PIL import ImageGrab

user32 = ctypes.windll.user32
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass


def get_window_title(hwnd):
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ''
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, length + 1)
    return buf.value.strip()


def get_window_rect(hwnd):
    rect = wt.RECT()
    if user32.GetWindowRect(hwnd, ctypes.byref(rect)):
        return rect.left, rect.top, rect.right, rect.bottom
    return None


def get_process_name(hwnd):
    pid = wt.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if not pid.value:
        return ''
    kernel32 = ctypes.windll.kernel32
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
    if not h:
        return ''
    try:
        buf = ctypes.create_unicode_buffer(260)
        size = wt.DWORD(260)
        if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return os.path.splitext(os.path.basename(buf.value))[0]
    finally:
        kernel32.CloseHandle(h)
    return ''


def find_target_window():
    fg = user32.GetForegroundWindow()
    fg_title = get_window_title(fg) if fg else ''
    if fg and fg_title and not fg_title.upper().startswith('SIGMA'):
        return fg

    found = [0]
    EnumWindowsProc = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(hwnd, lparam):
        if not user32.IsWindowVisible(hwnd) or user32.IsIconic(hwnd):
            return True
        title = get_window_title(hwnd)
        if not title or title.upper().startswith('SIGMA'):
            return True
        if title in ('Program Manager', 'Windows Input Experience'):
            return True
        r = get_window_rect(hwnd)
        if not r or (r[2] - r[0]) < 120 or (r[3] - r[1]) < 80:
            return True
        found[0] = hwnd
        return False

    user32.EnumWindows(EnumWindowsProc(cb), 0)
    return found[0] or fg


def get_monitors():
    monitors = []
    MONITORENUMPROC = ctypes.WINFUNCTYPE(wt.BOOL, wt.HMONITOR, wt.HDC, ctypes.POINTER(wt.RECT), wt.LPARAM)

    def cb(hmon, hdc, lprect, lparam):
        r = lprect.contents
        monitors.append((r.left, r.top, r.right, r.bottom))
        return True

    user32.EnumDisplayMonitors(0, 0, MONITORENUMPROC(cb), 0)
    return monitors or [(0, 0, user32.GetSystemMetrics(0), user32.GetSystemMetrics(1))]


def main():
    scope = sys.argv[1] if len(sys.argv) > 1 else 'full'
    max_width = int(sys.argv[2]) if len(sys.argv) > 2 else 1280
    ocr_png_path = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else ''

    hwnd = find_target_window()
    win_title = get_window_title(hwnd) if hwnd else ''
    win_proc = get_process_name(hwnd) if hwnd else ''
    win_rect = get_window_rect(hwnd) if hwnd else None
    monitors = get_monitors()

    # Select monitor containing active window (fallback primary)
    target_mon = monitors[0]
    if win_rect and (win_rect[2] - win_rect[0]) > 40:
        cx = (win_rect[0] + win_rect[2]) // 2
        cy = (win_rect[1] + win_rect[3]) // 2
        for m in monitors:
            if m[0] <= cx <= m[2] and m[1] <= cy <= m[3]:
                target_mon = m
                break

    cap_bbox = target_mon
    if scope == 'active' and win_rect and (win_rect[2] - win_rect[0]) >= 120 and (win_rect[3] - win_rect[1]) >= 80:
        v_left = min(m[0] for m in monitors)
        v_top = min(m[1] for m in monitors)
        v_right = max(m[2] for m in monitors)
        v_bottom = max(m[3] for m in monitors)
        left = max(v_left, win_rect[0])
        top = max(v_top, win_rect[1])
        right = min(v_right, win_rect[2])
        bottom = min(v_bottom, win_rect[3])
        if (right - left) >= 120 and (bottom - top) >= 80:
            cap_bbox = (left, top, right, bottom)

    img = ImageGrab.grab(bbox=cap_bbox, all_screens=True).convert('RGB')
    if ocr_png_path:
        img.save(ocr_png_path, format='PNG')

    orig_w, orig_h = img.size
    if orig_w > max_width:
        img.thumbnail((max_width, max_width))

    buf = io.BytesIO()
    img.save(buf, format='JPEG', quality=75, optimize=True)
    b64 = base64.b64encode(buf.getvalue()).decode('ascii')

    out = {
        'ok': True,
        'scope': scope,
        'width': orig_w,
        'height': orig_h,
        'captureBounds': {
            'left': cap_bbox[0],
            'top': cap_bbox[1],
            'width': cap_bbox[2] - cap_bbox[0],
            'height': cap_bbox[3] - cap_bbox[1]
        },
        'monitorCount': len(monitors),
        'activeWindow': {
            'title': win_title,
            'processName': win_proc,
            'bounds': {
                'left': win_rect[0] if win_rect else 0,
                'top': win_rect[1] if win_rect else 0,
                'width': (win_rect[2] - win_rect[0]) if win_rect else 0,
                'height': (win_rect[3] - win_rect[1]) if win_rect else 0
            }
        },
        'imageBase64': b64
    }
    print(json.dumps(out))


if __name__ == '__main__':
    main()
