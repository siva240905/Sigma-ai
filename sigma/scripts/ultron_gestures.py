"""Ultron Project Minority: MediaPipe Touchless Air Mouse & Gesture Daemon for Sigma PC."""

import collections
import ctypes
import ctypes.wintypes as wt
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request
import cv2
import mediapipe as mp
import numpy as np

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
MODEL_PATH = os.path.join(SCRIPT_DIR, 'hand_landmarker.task')

RAW_ARG = sys.argv[1] if len(sys.argv) > 1 else '4242'
if RAW_ARG.startswith('http://') or RAW_ARG.startswith('https://'):
    PORT = urllib.parse.urlparse(RAW_ARG).port or 4242
else:
    PORT = int(RAW_ARG)

user32 = ctypes.windll.user32
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_WHEEL = 0x0800

KEYEVENTF_KEYUP = 0x0002
VK_CONTROL = 0x11
VK_SHIFT = 0x10
VK_TAB = 0x09
VK_LEFT = 0x25
VK_RIGHT = 0x27
VK_VOLUME_MUTE = 0xAD
VK_MEDIA_PLAY_PAUSE = 0xB3


def get_screen_size():
    return max(1, int(user32.GetSystemMetrics(0))), max(1, int(user32.GetSystemMetrics(1)))


def get_cursor_pos():
    pt = wt.POINT()
    if user32.GetCursorPos(ctypes.byref(pt)):
        return int(pt.x), int(pt.y)
    sw, sh = get_screen_size()
    return sw // 2, sh // 2


def emit_event(kind, **extra):
    payload = {'event': kind, **extra}
    try:
        print(json.dumps(payload), flush=True)
    except Exception:
        pass


def send_vk(vk):
    user32.keybd_event(vk, 0, 0, 0)
    time.sleep(0.025)
    user32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)


def send_hotkey(*vks):
    for vk in vks:
        user32.keybd_event(vk, 0, 0, 0)
    time.sleep(0.025)
    for vk in reversed(vks):
        user32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)


def mouse_click(button='left'):
    if button == 'right':
        user32.mouse_event(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, 0)
        time.sleep(0.02)
        user32.mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, 0)
    else:
        user32.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        time.sleep(0.02)
        user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)


def mouse_double_click():
    mouse_click('left')
    time.sleep(0.06)
    mouse_click('left')


def mouse_scroll(delta):
    user32.mouse_event(MOUSEEVENTF_WHEEL, 0, 0, int(delta), 0)


def post_activate():
    try:
        req = urllib.request.Request(
            f'http://127.0.0.1:{PORT}/api/overlay/activate',
            data=json.dumps({'source': 'gesture'}).encode('utf-8'),
            headers={'Content-Type': 'application/json'},
            method='POST',
        )
        urllib.request.urlopen(req, timeout=2).read()
    except Exception:
        pass


def dist2d(a, b):
    return math.hypot(a.x - b.x, a.y - b.y)


def finger_states(lm):
    """Return [thumb, index, middle, ring, pinky] extended booleans from 21 hand landmarks."""
    wrist = lm[0]
    hand_scale = max(0.04, dist2d(wrist, lm[9]))

    # Thumb: compare tip distance to pinky MCP vs IP joint to pinky MCP
    thumb_up = dist2d(lm[4], lm[17]) > dist2d(lm[3], lm[17]) * 1.15 and dist2d(lm[4], lm[5]) > hand_scale * 0.42

    def is_up(tip_idx, pip_idx):
        return (lm[tip_idx].y < lm[pip_idx].y - 0.02) and (dist2d(wrist, lm[tip_idx]) > dist2d(wrist, lm[pip_idx]) * 1.10)

    index_up = is_up(8, 6)
    middle_up = is_up(12, 10)
    ring_up = is_up(16, 14)
    pinky_up = is_up(20, 18)
    return thumb_up, index_up, middle_up, ring_up, pinky_up, hand_scale


def map_to_screen(nx, ny, sw, sh):
    # Comfortable active control box inside webcam FOV so edges are easy to reach
    x_min, x_max = 0.16, 0.84
    y_min, y_max = 0.14, 0.82
    ux = max(0.0, min(1.0, (nx - x_min) / (x_max - x_min)))
    uy = max(0.0, min(1.0, (ny - y_min) / (y_max - y_min)))
    return ux * (sw - 1), uy * (sh - 1)


class OneEuroFilter:
    """Adaptive low-pass filter: ultra-steady when still, fast with zero lag when sweeping."""

    def __init__(self, min_cutoff=0.85, beta=0.04, d_cutoff=1.0):
        self.min_cutoff = min_cutoff
        self.beta = beta
        self.d_cutoff = d_cutoff
        self.x_prev = None
        self.dx_prev = 0.0
        self.t_prev = None

    def _alpha(self, dt, cutoff):
        tau = 1.0 / (2.0 * math.pi * cutoff)
        return 1.0 / (1.0 + tau / max(1e-4, dt))

    def reset(self, value=None, now=None):
        self.x_prev = value
        self.dx_prev = 0.0
        self.t_prev = now

    def __call__(self, x, now):
        if self.x_prev is None or self.t_prev is None:
            self.x_prev = float(x)
            self.t_prev = now
            return float(x)
        dt = max(1e-3, now - self.t_prev)
        self.t_prev = now
        dx = (x - self.x_prev) / dt
        a_d = self._alpha(dt, self.d_cutoff)
        dx_hat = a_d * dx + (1.0 - a_d) * self.dx_prev
        self.dx_prev = dx_hat
        cutoff = self.min_cutoff + self.beta * abs(dx_hat)
        a = self._alpha(dt, cutoff)
        x_hat = a * x + (1.0 - a) * self.x_prev
        self.x_prev = x_hat
        return x_hat


def create_landmarker():
    if not os.path.exists(MODEL_PATH):
        return None
    opts = mp.tasks.vision.HandLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_path=MODEL_PATH),
        running_mode=mp.tasks.vision.RunningMode.VIDEO,
        num_hands=1,
        min_hand_detection_confidence=0.68,
        min_hand_presence_confidence=0.68,
        min_tracking_confidence=0.68,
    )
    return mp.tasks.vision.HandLandmarker.create_from_options(opts)


def main():
    landmarker = create_landmarker()
    if landmarker is None:
        sys.stderr.write('Missing hand_landmarker.task model file\n')
        sys.stderr.flush()
        sys.exit(1)

    cap = cv2.VideoCapture(0, cv2.CAP_DSHOW)
    if not cap.isOpened():
        cap = cv2.VideoCapture(0)
    if not cap.isOpened():
        sys.stderr.write('No webcam available\n')
        sys.stderr.flush()
        sys.exit(1)

    cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
    print(json.dumps({'ok': True, 'ready': True, 'port': PORT, 'mode': 'mediapipe_air_mouse'}), flush=True)

    sw, sh = get_screen_size()
    smooth_x, smooth_y = get_cursor_pos()
    filter_x = OneEuroFilter(min_cutoff=0.72, beta=0.048)
    filter_y = OneEuroFilter(min_cutoff=0.72, beta=0.048)

    left_pinch_frames = 0
    pinch_active = False
    pinch_started_at = 0.0
    dragging = False
    last_click_release_at = 0.0
    pending_single_click = False
    cursor_frozen_until = 0.0

    right_pinch_frames = 0
    right_pinch_active = False
    two_finger_frames = 0
    prev_scroll_y = None
    prev_zoom_y = None
    swipe_hist_x = collections.deque(maxlen=7)

    hold_name = None
    hold_started_at = 0.0
    cooldowns = {}
    last_ts_ms = 0

    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                time.sleep(0.05)
                continue

            now = time.monotonic()
            if pending_single_click and (now - last_click_release_at) > 0.34:
                # Commit delayed single click only if not followed by a second quick pinch
                pending_single_click = False

            frame = cv2.flip(frame, 1)
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
            ts_ms = max(last_ts_ms + 1, int(now * 1000))
            last_ts_ms = ts_ms

            try:
                res = landmarker.detect_for_video(mp_image, ts_ms)
            except Exception:
                time.sleep(0.03)
                continue

            if not res.hand_landmarks:
                if dragging:
                    user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
                    dragging = False
                    emit_event('drag_end')
                left_pinch_frames = 0
                right_pinch_frames = 0
                two_finger_frames = 0
                pinch_active = False
                right_pinch_active = False
                prev_scroll_y = None
                prev_zoom_y = None
                swipe_hist_x.clear()
                hold_name = None
                time.sleep(0.025)
                continue

            lm = res.hand_landmarks[0]
            thumb_up, index_up, middle_up, ring_up, pinky_up, hand_scale = finger_states(lm)

            # Pinch distances normalized by hand size
            pinch_idx = dist2d(lm[4], lm[8]) / hand_scale
            pinch_mid = dist2d(lm[4], lm[12]) / hand_scale

            # 1. Right Click: intentional Thumb + Middle pinch with middle extended forward (never curled in palm!)
            middle_forward = dist2d(lm[0], lm[12]) > hand_scale * 0.96 and lm[12].y < lm[9].y + 0.03
            is_right_pinch_pose = (
                pinch_mid < 0.28
                and pinch_idx > 0.44
                and index_up
                and middle_forward
                and not ring_up
                and not pinky_up
                and not dragging
                and not pinch_active
            )
            if is_right_pinch_pose:
                right_pinch_frames += 1
                if right_pinch_frames >= 2 and not right_pinch_active and (now - cooldowns.get('rclick', 0)) > 0.85:
                    right_pinch_active = True
                    cooldowns['rclick'] = now
                    mouse_click('right')
                    cx, cy = get_cursor_pos()
                    emit_event('right_click', x=cx, y=cy, label='RIGHT CLICK')
            else:
                right_pinch_frames = 0
                if pinch_mid > 0.44 or not middle_forward:
                    right_pinch_active = False

            # 2. Left Click / Double-Click / Drag: tight Thumb + Index pinch (2-frame debounce)
            is_left_pinch_pose = (
                pinch_idx < 0.29
                and pinch_mid > 0.38
                and not middle_up
                and not ring_up
                and not pinky_up
                and not right_pinch_active
            )
            if is_left_pinch_pose and not pinch_active:
                left_pinch_frames += 1
                if left_pinch_frames >= 2:
                    pinch_active = True
                    pinch_started_at = now
                    cursor_frozen_until = now + 0.26
                    if pending_single_click and (now - last_click_release_at) <= 0.48:
                        pending_single_click = False
                        mouse_click('left')
                        cx, cy = get_cursor_pos()
                        emit_event('double_click', x=cx, y=cy, label='DOUBLE CLICK')
                        last_click_release_at = 0.0
                    else:
                        mouse_click('left')
                        pending_single_click = True
                        cx, cy = get_cursor_pos()
                        emit_event('click', x=cx, y=cy, label='CLICK')
            else:
                if not is_left_pinch_pose:
                    left_pinch_frames = 0
                if pinch_active:
                    if not dragging and (now - pinch_started_at) >= 0.55 and pinch_idx < 0.40:
                        dragging = True
                        pending_single_click = False
                        user32.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
                        emit_event('drag_start', label='DRAGGING')
                    elif pinch_idx > 0.44:
                        pinch_active = False
                        if dragging:
                            dragging = False
                            user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
                            emit_event('drag_end', label='DROP')
                        else:
                            last_click_release_at = now

            # 3. Air Mouse Cursor Movement (One-Euro filtered + pre-pinch stabilizer lock)
            if (index_up and not middle_up and not ring_up and not pinky_up) or dragging:
                two_finger_frames = 0
                prev_scroll_y = None
                prev_zoom_y = None
                swipe_hist_x.clear()
                hold_name = None

                # Freeze cursor during pre-pinch approach (pinch_idx < 0.45) & click release so target aim stays locked
                pre_pinch_stabilize = (pinch_idx < 0.45 or pinch_mid < 0.43) and not dragging
                if not pre_pinch_stabilize and now >= cursor_frozen_until:
                    aim_x = lm[8].x * 0.68 + lm[6].x * 0.32
                    aim_y = lm[8].y * 0.68 + lm[6].y * 0.32
                    rx, ry = map_to_screen(aim_x, aim_y, sw, sh)
                    fx = int(round(filter_x(rx, now)))
                    fy = int(round(filter_y(ry, now)))
                    fx = max(1, min(sw - 2, fx))
                    fy = max(1, min(sh - 2, fy))
                    if math.hypot(fx - smooth_x, fy - smooth_y) >= 2.2:
                        smooth_x, smooth_y = fx, fy
                        user32.SetCursorPos(smooth_x, smooth_y)
                time.sleep(0.014)
                continue

            # 4. Two-Finger Trackpad Mode (2-frame settle before scrolling/swiping)
            if index_up and middle_up and not ring_up and not pinky_up and pinch_idx > 0.40 and pinch_mid > 0.40:
                two_finger_frames += 1
                prev_zoom_y = None
                hold_name = None
                if two_finger_frames < 2:
                    time.sleep(0.02)
                    continue
                mid_x = (lm[8].x + lm[12].x) * 0.5
                mid_y = (lm[8].y + lm[12].y) * 0.5
                swipe_hist_x.append((now, mid_x))

                if len(swipe_hist_x) >= 4:
                    t0, x0 = swipe_hist_x[0]
                    dt = now - t0
                    vx = mid_x - x0
                    if 0.04 < dt < 0.45 and abs(vx) > 0.13 and (now - cooldowns.get('swipe', 0)) > 0.95:
                        cooldowns['swipe'] = now
                        swipe_hist_x.clear()
                        prev_scroll_y = None
                        if vx > 0:
                            send_vk(VK_RIGHT)
                            emit_event('swipe', direction='right', label='SWIPE RIGHT')
                        else:
                            send_vk(VK_LEFT)
                            emit_event('swipe', direction='left', label='SWIPE LEFT')
                        time.sleep(0.02)
                        continue

                if prev_scroll_y is not None:
                    dy = mid_y - prev_scroll_y
                    if abs(dy) > 0.009:
                        wheel = int(-dy * 1550)
                        wheel = max(-320, min(320, wheel))
                        if abs(wheel) >= 18:
                            mouse_scroll(wheel)
                prev_scroll_y = mid_y
                time.sleep(0.02)
                continue

            two_finger_frames = 0
            prev_scroll_y = None

            # 5. Three-Finger Precision Mode (Index + Middle + Ring up, Pinky relaxed/down):
            #    Horizontal flick = Switch Tab (Ctrl+Tab / Ctrl+Shift+Tab) | Vertical = Zoom (Ctrl+Wheel)
            pinky_clearly_high = pinky_up and (lm[20].y < lm[18].y - 0.04)
            if index_up and middle_up and ring_up and not pinky_clearly_high:
                hold_name = None
                x3 = lm[12].x
                y3 = lm[12].y
                swipe_hist_x.append((now, x3))
                if len(swipe_hist_x) >= 4:
                    t0, x0 = swipe_hist_x[0]
                    dt = now - t0
                    vx = x3 - x0
                    if 0.04 < dt < 0.55 and abs(vx) > 0.10 and (now - cooldowns.get('tab', 0)) > 0.90:
                        cooldowns['tab'] = now
                        swipe_hist_x.clear()
                        prev_zoom_y = None
                        if vx > 0:
                            send_hotkey(VK_CONTROL, VK_TAB)
                            emit_event('tab', direction='next', label='NEXT TAB')
                        else:
                            send_hotkey(VK_CONTROL, VK_SHIFT, VK_TAB)
                            emit_event('tab', direction='prev', label='PREV TAB')
                        time.sleep(0.02)
                        continue

                if prev_zoom_y is not None:
                    dy = y3 - prev_zoom_y
                    if abs(dy) > 0.022 and (now - cooldowns.get('zoom', 0)) > 0.25:
                        cooldowns['zoom'] = now
                        user32.keybd_event(VK_CONTROL, 0, 0, 0)
                        mouse_scroll(120 if dy < 0 else -120)
                        user32.keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0)
                        emit_event('zoom', direction='in' if dy < 0 else 'out', label='ZOOM IN' if dy < 0 else 'ZOOM OUT')
                prev_zoom_y = y3
                time.sleep(0.025)
                continue

            prev_zoom_y = None
            swipe_hist_x.clear()

            # 6. Deliberate Hold Gestures (require 0.42s steady hold so transitions never misfire)
            target_hold = None
            if thumb_up and index_up and middle_up and ring_up and pinky_up:
                target_hold = 'wake_orb'
            elif not thumb_up and index_up and middle_up and ring_up and pinky_up:
                target_hold = 'play_pause'
            elif thumb_up and pinky_up and not index_up and not middle_up and not ring_up:
                target_hold = 'mute'

            if target_hold:
                if hold_name != target_hold:
                    hold_name = target_hold
                    hold_started_at = now
                elif (now - hold_started_at) >= 0.42:
                    cd = 3.0 if target_hold == 'wake_orb' else 1.8
                    if (now - cooldowns.get(target_hold, 0)) > cd:
                        cooldowns[target_hold] = now
                        hold_name = None
                        if target_hold == 'wake_orb':
                            post_activate()
                            emit_event('wake_orb', label='WAKE SIGMA')
                        elif target_hold == 'play_pause':
                            send_vk(VK_MEDIA_PLAY_PAUSE)
                            emit_event('play_pause', label='PLAY / PAUSE')
                        elif target_hold == 'mute':
                            send_vk(VK_VOLUME_MUTE)
                            emit_event('mute', label='MUTE TOGGLE')
            else:
                hold_name = None

            time.sleep(0.02)
    finally:
        if dragging:
            try:
                user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
            except Exception:
                pass
        try:
            landmarker.close()
        except Exception:
            pass
        cap.release()


if __name__ == '__main__':
    main()
