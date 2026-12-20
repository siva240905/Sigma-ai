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
SWP_SHOWWINDOW = 0x0040

TRANS_COLOR = '#010101'
WIN_W = 240
WIN_H = 110
TIP_X = 28
TIP_Y = 24


def get_screen_size():
    return max(1, user32.GetSystemMetrics(0)), max(1, user32.GetSystemMetrics(1))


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
        self.label_text = 'SIGMA'
        self.ripple_radius = 0
        self.ripple_steps = 0
        self.animating = False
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
            self.hwnd = target_hwnd
        except Exception:
            self.hwnd = 0

    def _apply_geometry(self):
        wx = int(round(self.x - TIP_X))
        wy = int(round(self.y - TIP_Y))
        self.root.geometry(f'{WIN_W}x{WIN_H}+{wx}+{wy}')

    def _draw_pointer(self):
        c = self.canvas
        c.delete('all')

        # Optional click pulse ring centered on cursor tip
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

        # Crisp matte-black & cyan-trimmed SIGMA pointer arrow (tip at TIP_X, TIP_Y)
        pts = [
            TIP_X, TIP_Y,
            TIP_X, TIP_Y + 26,
            TIP_X + 7, TIP_Y + 20,
            TIP_X + 12, TIP_Y + 30,
            TIP_X + 16, TIP_Y + 28,
            TIP_X + 11, TIP_Y + 18,
            TIP_X + 20, TIP_Y + 18,
        ]
        # Outer glowing halo + Matte Black body + Silver White crisp edge
        c.create_polygon(pts, fill='#0B0B0B', outline='#22D3EE', width=2.4)
        inner_pts = [
            TIP_X + 2, TIP_Y + 4,
            TIP_X + 2, TIP_Y + 22,
            TIP_X + 7, TIP_Y + 17,
            TIP_X + 16, TIP_Y + 16,
        ]
        c.create_polygon(inner_pts, fill='#16181D', outline='#F5F5F5', width=1)

        # Compact status pill next to the arrow
        tag = str(self.label_text or 'SIGMA')[:26]
        pill_x1 = TIP_X + 20
        pill_y1 = TIP_Y + 22
        pill_w = max(58, len(tag) * 7 + 18)
        pill_x2 = min(WIN_W - 4, pill_x1 + pill_w)
        pill_y2 = pill_y1 + 22
        c.create_rectangle(pill_x1, pill_y1, pill_x2, pill_y2, fill='#0B0B0B', outline='#22D3EE', width=1.4)
        c.create_oval(pill_x1 + 6, pill_y1 + 8, pill_x1 + 12, pill_y1 + 14, fill='#22D3EE', outline='')
        c.create_text(
            pill_x1 + 17,
            (pill_y1 + pill_y2) // 2,
            text=tag,
            anchor='w',
            fill='#F5F5F5',
            font=('Segoe UI Semibold', 8)
        )

    def _show_now(self):
        if not self.visible:
            self.root.deiconify()
            self.visible = True
        self._apply_click_through()
        self._apply_geometry()
        self._draw_pointer()

    def _hide_now(self):
        if self.visible:
            self.root.withdraw()
            self.visible = False

    def _animate_move(self, tx, ty, label=None, ripple=False):
        if label is not None:
            self.label_text = label or 'SIGMA'
        self._show_now()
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
            return

        dur_ms = min(360.0, max(150.0, 130.0 + 42.0 * math.log2(1.0 + dist / 24.0)))
        bend = (-1 if random.random() < 0.5 else 1) * min(85.0, max(18.0, dist * (0.08 + random.random() * 0.06)))
        steps = max(12, min(24, int(round(dur_ms / 15.0))))
        cx = (sx + tx) / 2.0 - (dy / dist) * bend
        cy = (sy + ty) / 2.0 + (dx / dist) * bend
        step_ms = max(10, int(round(dur_ms / steps)))

        self.animating = True

        def tick(step_idx):
            if step_idx > steps:
                self.x, self.y = tx, ty
                self.animating = False
                self._apply_geometry()
                if ripple:
                    self._start_ripple()
                else:
                    self._draw_pointer()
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

        if op == 'quit':
            self.root.quit()
            return {'ok': True, 'op': 'quit'}

        if op == 'get':
            return {'ok': True, 'visible': self.visible, 'x': int(self.x), 'y': int(self.y), 'label': self.label_text}

        if op == 'show':
            if cmd.get('x') is not None and cmd.get('y') is not None:
                self.x = max(4, min(sw - 4, int(cmd['x'])))
                self.y = max(4, min(sh - 4, int(cmd['y'])))
            if cmd.get('label'):
                self.label_text = str(cmd['label'])
            else:
                self.label_text = 'SIGMA'
            self._show_now()
            self._start_ripple()
            return {'ok': True, 'visible': True, 'x': int(self.x), 'y': int(self.y)}

        if op == 'hide':
            self._hide_now()
            return {'ok': True, 'visible': False, 'x': int(self.x), 'y': int(self.y)}

        if op == 'move':
            tx = max(4, min(sw - 4, int(cmd.get('x', self.x))))
            ty = max(4, min(sh - 4, int(cmd.get('y', self.y))))
            lbl = str(cmd.get('label') or 'SIGMA')
            self._animate_move(tx, ty, label=lbl, ripple=bool(cmd.get('ripple', False)))
            return {'ok': True, 'visible': True, 'x': tx, 'y': ty, 'label': lbl}

        if op == 'move_rel':
            if cmd.get('center'):
                tx, ty = sw // 2, sh // 2
            else:
                tx = max(4, min(sw - 4, int(self.x + int(cmd.get('dx', 0)))))
                ty = max(4, min(sh - 4, int(self.y + int(cmd.get('dy', 0)))))
            lbl = str(cmd.get('label') or 'SIGMA')
            self._animate_move(tx, ty, label=lbl, ripple=bool(cmd.get('ripple', False)))
            return {'ok': True, 'visible': True, 'x': tx, 'y': ty, 'label': lbl}

        if op == 'ripple':
            if cmd.get('x') is not None and cmd.get('y') is not None:
                self.x = max(4, min(sw - 4, int(cmd['x'])))
                self.y = max(4, min(sh - 4, int(cmd['y'])))
            if cmd.get('label'):
                self.label_text = str(cmd['label'])
            self._show_now()
            self._start_ripple()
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
