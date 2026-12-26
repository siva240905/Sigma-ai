import ctypes
import ctypes.wintypes as wt
import json
import math
import queue
import random
import sys
import threading
import tkinter as tk

user32 = ctypes.WinDLL('user32', use_last_error=True)
try:
    set_ctx = getattr(user32, 'SetProcessDpiAwarenessContext', None)
    if not (set_ctx and set_ctx(ctypes.c_void_p(-4))):
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

GWL_EXSTYLE = -20
WS_EX_LAYERED = 0x00080000
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
HWND_TOPMOST = -1
SWP_NOMOVE = 0x0002
SWP_NOSIZE = 0x0001
SWP_NOACTIVATE = 0x0010

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79

TRANS_COLOR = '#010101'
WIN_W = 320
WIN_H = 120
TIP_X = 28
TIP_Y = 24


def get_screen_size():
    return max(1, user32.GetSystemMetrics(0)), max(1, user32.GetSystemMetrics(1))


def get_virtual_bounds():
    vx = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
    vy = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
    vw = max(1, user32.GetSystemMetrics(SM_CXVIRTUALSCREEN))
    vh = max(1, user32.GetSystemMetrics(SM_CYVIRTUALSCREEN))
    return vx, vy, vx + vw, vy + vh


def get_os_cursor():
    pt = wt.POINT()
    if user32.GetCursorPos(ctypes.byref(pt)):
        return int(pt.x), int(pt.y)
    sw, sh = get_screen_size()
    return sw // 2, sh // 2


class SigmaPointerOverlay:
    def __init__(self):
        self.root = tk.Tk()
        self.root.title('SIGMA Pointer Overlay')
        self.root.overrideredirect(True)
        self.root.configure(bg=TRANS_COLOR)
        self.root.attributes('-topmost', True)
        self.root.attributes('-transparentcolor', TRANS_COLOR)

        sw, sh = get_screen_size()
        self.x = sw // 2 + 60
        self.y = sh // 2
        self.visible = False
        self.pinned = False
        self.label_text = 'SIGMA'
        self.ripple_radius = 0
        self.ripple_steps = 0
        self.hide_after_id = None
        self.move_token = 0
        self.cmd_queue = queue.Queue()

        self.canvas = tk.Canvas(
            self.root,
            width=WIN_W,
            height=WIN_H,
            bg=TRANS_COLOR,
            highlightthickness=0,
            bd=0
        )
        self.canvas.pack(fill='both', expand=True)

        self._apply_geometry()
        self._draw_pointer()
        self.root.update_idletasks()
        self._apply_click_through()
        self.root.withdraw()

        self.stdin_thread = threading.Thread(target=self._read_stdin, daemon=True)
        self.stdin_thread.start()
        self.root.after(16, self._poll_queue)

    def _apply_click_through(self):
        try:
            hwnd = self.root.winfo_id()
            parent = user32.GetParent(hwnd)
            target_hwnd = parent if parent else hwnd
            ex = user32.GetWindowLongW(target_hwnd, GWL_EXSTYLE)
            user32.SetWindowLongW(
                target_hwnd,
                GWL_EXSTYLE,
                ex | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
            )
            user32.SetWindowPos(
                target_hwnd,
                wt.HWND(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
            )
        except Exception:
            pass

    def _apply_geometry(self):
        wx = int(round(self.x - TIP_X))
        wy = int(round(self.y - TIP_Y))
        self.root.geometry(f'{WIN_W}x{WIN_H}+{wx}+{wy}')

    def _cancel_auto_hide(self):
        if self.hide_after_id is not None:
            try:
                self.root.after_cancel(self.hide_after_id)
            except Exception:
                pass
            self.hide_after_id = None

    def _schedule_auto_hide(self, delay_ms):
        self._cancel_auto_hide()
        if self.pinned or not delay_ms or delay_ms <= 0:
            return
        self.hide_after_id = self.root.after(int(delay_ms), self._hide_now)

    def _draw_pointer(self):
        c = self.canvas
        c.delete('all')

        if self.ripple_radius > 0:
            r = self.ripple_radius
            c.create_oval(
                TIP_X - r,
                TIP_Y - r,
                TIP_X + r,
                TIP_Y + r,
                outline='#22D3EE',
                width=2
            )
            if r > 6:
                r2 = r * 0.55
                c.create_oval(
                    TIP_X - r2,
                    TIP_Y - r2,
                    TIP_X + r2,
                    TIP_Y + r2,
                    outline='#F5F5F5',
                    width=1.5
                )

        # Matte Black + Cyan + Silver White SIGMA arrow (tip at TIP_X, TIP_Y)
        pts = [
            TIP_X, TIP_Y,
            TIP_X, TIP_Y + 26,
            TIP_X + 7, TIP_Y + 20,
            TIP_X + 12, TIP_Y + 30,
            TIP_X + 16, TIP_Y + 28,
            TIP_X + 11, TIP_Y + 18,
            TIP_X + 20, TIP_Y + 18,
        ]
        c.create_polygon(pts, fill='#0B0B0B', outline='#22D3EE', width=2.4)
        inner_pts = [
            TIP_X + 2, TIP_Y + 4,
            TIP_X + 2, TIP_Y + 22,
            TIP_X + 7, TIP_Y + 17,
            TIP_X + 16, TIP_Y + 16,
        ]
        c.create_polygon(inner_pts, fill='#16181D', outline='#F5F5F5', width=1)

        # Measure exact rendered text bbox so text NEVER overflows the cyan pill box
        tag = str(self.label_text or 'SIGMA')[:28]
        pill_x1 = TIP_X + 20
        pill_y1 = TIP_Y + 22
        pill_y2 = pill_y1 + 24
        txt_x = pill_x1 + 18
        txt_y = (pill_y1 + pill_y2) // 2
        txt_id = c.create_text(
            txt_x,
            txt_y,
            text=tag,
            anchor='w',
            fill='#F5F5F5',
            font=('Segoe UI Semibold', 8)
        )
        bbox = c.bbox(txt_id)
        text_right = bbox[2] if bbox else (txt_x + len(tag) * 7)
        pill_x2 = min(WIN_W - 4, max(pill_x1 + 66, text_right + 10))
        rect_id = c.create_rectangle(
            pill_x1,
            pill_y1,
            pill_x2,
            pill_y2,
            fill='#0B0B0B',
            outline='#22D3EE',
            width=1.4
        )
        dot_id = c.create_oval(
            pill_x1 + 7,
            pill_y1 + 9,
            pill_x1 + 13,
            pill_y1 + 15,
            fill='#22D3EE',
            outline=''
        )
        c.tag_raise(dot_id, rect_id)
        c.tag_raise(txt_id, rect_id)

    def _show_now(self):
        if not self.visible:
            self.root.deiconify()
            self.visible = True
        self._apply_click_through()
        self._apply_geometry()
        self._draw_pointer()

    def _hide_now(self):
        self._cancel_auto_hide()
        self.move_token += 1
        if self.visible:
            self.root.withdraw()
            self.visible = False

    def _animate_move(self, tx, ty, label=None, ripple=False, auto_hide_ms=0):
        self._cancel_auto_hide()
        if label is not None:
            self.label_text = label or 'SIGMA'
        self._show_now()
        self.move_token += 1
        my_token = self.move_token

        sx, sy = self.x, self.y
        dx, dy = tx - sx, ty - sy
        dist = math.hypot(dx, dy)
        if dist < 4:
            self.x, self.y = tx, ty
            self._apply_geometry()
            if ripple:
                self._start_ripple()
            else:
                self._draw_pointer()
            if auto_hide_ms > 0:
                self._schedule_auto_hide(auto_hide_ms)
            return

        dur_ms = min(210.0, max(110.0, 90.0 + 28.0 * math.log2(1.0 + dist / 24.0)))
        bend = (-1 if random.random() < 0.5 else 1) * min(65.0, max(12.0, dist * (0.06 + random.random() * 0.04)))
        steps = max(10, min(16, int(round(dur_ms / 13.0))))
        cx = (sx + tx) / 2.0 - (dy / dist) * bend
        cy = (sy + ty) / 2.0 + (dx / dist) * bend
        step_ms = max(10, int(round(dur_ms / steps)))

        def tick(step_idx):
            if my_token != self.move_token:
                return
            if step_idx > steps:
                self.x, self.y = tx, ty
                self._apply_geometry()
                if ripple:
                    self._start_ripple()
                else:
                    self._draw_pointer()
                if auto_hide_ms > 0:
                    self._schedule_auto_hide(auto_hide_ms)
                return
            t = step_idx / float(steps)
            u = t * t * t * (10.0 - 15.0 * t + 6.0 * t * t)
            v = 1.0 - u
            self.x = int(round(v * v * sx + 2.0 * v * u * cx + u * u * tx))
            self.y = int(round(v * v * sy + 2.0 * v * u * cy + u * u * ty))
            self._apply_geometry()
            self.root.after(step_ms, lambda: tick(step_idx + 1))

        tick(1)

    def _start_ripple(self):
        self.ripple_steps = 0

        def pulse():
            self.ripple_steps += 1
            if self.ripple_steps > 10:
                self.ripple_radius = 0
                self._draw_pointer()
                return
            self.ripple_radius = 4 + self.ripple_steps * 2.2
            self._draw_pointer()
            self.root.after(28, pulse)

        pulse()

    def _read_stdin(self):
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                cmd = json.loads(line)
                self.cmd_queue.put(cmd)
            except Exception as err:
                sys.stdout.write(json.dumps({'ok': False, 'error': str(err)}) + '\n')
                sys.stdout.flush()
        self.cmd_queue.put({'op': 'quit'})

    def _handle_cmd(self, cmd):
        op = str(cmd.get('op', '')).lower()
        sw, sh = get_screen_size()
        vx0, vy0, vx1, vy1 = get_virtual_bounds()

        if op == 'quit':
            self.root.quit()
            return {'ok': True, 'op': 'quit'}

        if op == 'get':
            return {
                'ok': True,
                'visible': self.visible,
                'pinned': self.pinned,
                'x': int(self.x),
                'y': int(self.y),
                'label': self.label_text
            }

        if op == 'wake':
            self._cancel_auto_hide()
            if not self.visible and cmd.get('followCursor', True):
                ux, uy = get_os_cursor()
                self.x = max(24, min(sw - 140, ux + 44))
                self.y = max(24, min(sh - 80, uy + 24))
            if cmd.get('x') is not None and cmd.get('y') is not None:
                self.x = max(vx0 + 2, min(vx1 - 2, int(cmd['x'])))
                self.y = max(vy0 + 2, min(vy1 - 2, int(cmd['y'])))
            self.label_text = str(cmd.get('label') or 'SIGMA WORKING')
            self._show_now()
            # Safety fallback auto-hide if no done arrives
            self._schedule_auto_hide(int(cmd.get('autoHideMs', 15000)))
            return {'ok': True, 'visible': True, 'x': int(self.x), 'y': int(self.y)}

        if op == 'done':
            if not self.visible:
                return {'ok': True, 'visible': False, 'x': int(self.x), 'y': int(self.y)}
            if cmd.get('label'):
                self.label_text = str(cmd['label'])
                self._draw_pointer()
            hide_ms = int(cmd.get('hideAfterMs', 1600))
            if not self.pinned and hide_ms > 0:
                self._schedule_auto_hide(hide_ms)
            return {'ok': True, 'visible': self.visible, 'x': int(self.x), 'y': int(self.y)}

        if op == 'show':
            self._cancel_auto_hide()
            if 'pinned' in cmd:
                self.pinned = bool(cmd['pinned'])
            if cmd.get('x') is not None and cmd.get('y') is not None:
                self.x = max(vx0 + 2, min(vx1 - 2, int(cmd['x'])))
                self.y = max(vy0 + 2, min(vy1 - 2, int(cmd['y'])))
            self.label_text = str(cmd.get('label') or 'SIGMA')
            self._show_now()
            self._start_ripple()
            auto_hide_ms = int(cmd.get('autoHideMs', 0))
            if auto_hide_ms > 0:
                self._schedule_auto_hide(auto_hide_ms)
            return {'ok': True, 'visible': True, 'pinned': self.pinned, 'x': int(self.x), 'y': int(self.y)}

        if op == 'hide':
            self.pinned = False
            self._hide_now()
            return {'ok': True, 'visible': False, 'x': int(self.x), 'y': int(self.y)}

        if op == 'move':
            tx = max(vx0 + 2, min(vx1 - 2, int(cmd.get('x', self.x))))
            ty = max(vy0 + 2, min(vy1 - 2, int(cmd.get('y', self.y))))
            lbl = str(cmd.get('label') or 'SIGMA')
            auto_hide_ms = int(cmd.get('autoHideMs', 2200))
            self._animate_move(tx, ty, label=lbl, ripple=bool(cmd.get('ripple', False)), auto_hide_ms=auto_hide_ms)
            return {'ok': True, 'visible': True, 'x': tx, 'y': ty, 'label': lbl}

        if op == 'move_rel':
            if cmd.get('center'):
                tx, ty = sw // 2, sh // 2
            else:
                tx = max(vx0 + 2, min(vx1 - 2, int(self.x) + int(cmd.get('dx', 0))))
                ty = max(vy0 + 2, min(vy1 - 2, int(self.y) + int(cmd.get('dy', 0))))
            lbl = str(cmd.get('label') or 'SIGMA')
            auto_hide_ms = int(cmd.get('autoHideMs', 2200))
            self._animate_move(tx, ty, label=lbl, ripple=bool(cmd.get('ripple', False)), auto_hide_ms=auto_hide_ms)
            return {'ok': True, 'visible': True, 'x': tx, 'y': ty, 'label': lbl}

        if op == 'ripple':
            self._cancel_auto_hide()
            if cmd.get('x') is not None and cmd.get('y') is not None:
                self.x = max(vx0 + 2, min(vx1 - 2, int(cmd['x'])))
                self.y = max(vy0 + 2, min(vy1 - 2, int(cmd['y'])))
            if cmd.get('label'):
                self.label_text = str(cmd['label'])
            self._show_now()
            self._start_ripple()
            auto_hide_ms = int(cmd.get('autoHideMs', 1800))
            if auto_hide_ms > 0:
                self._schedule_auto_hide(auto_hide_ms)
            return {'ok': True, 'visible': True, 'x': int(self.x), 'y': int(self.y)}

        return {'ok': False, 'error': f'Unknown op: {op}'}

    def _poll_queue(self):
        try:
            while True:
                cmd = self.cmd_queue.get_nowait()
                res = self._handle_cmd(cmd)
                sys.stdout.write(json.dumps(res) + '\n')
                sys.stdout.flush()
        except queue.Empty:
            pass
        self.root.after(16, self._poll_queue)

    def run(self):
        self.root.mainloop()


if __name__ == '__main__':
    SigmaPointerOverlay().run()
