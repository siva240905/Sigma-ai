"""Ultron Project Minority: Touchless Spatial Webcam Gesture Daemon for Sigma PC."""

import collections
import ctypes
import json
import sys
import time
import urllib.parse
import urllib.request
import cv2
import numpy as np

RAW_ARG = sys.argv[1] if len(sys.argv) > 1 else '4242'
if RAW_ARG.startswith('http://') or RAW_ARG.startswith('https://'):
    PORT = urllib.parse.urlparse(RAW_ARG).port or 4242
else:
    PORT = int(RAW_ARG)
PID_FILE = sys.argv[2] if len(sys.argv) > 2 else ''

user32 = ctypes.windll.user32
VK_MEDIA_NEXT_TRACK = 0xB0
VK_MEDIA_PREV_TRACK = 0xB1
VK_MEDIA_PLAY_PAUSE = 0xB3
VK_VOLUME_UP = 0xAF
VK_VOLUME_DOWN = 0xAE


def press_vk(vk):
    user32.keybd_event(vk, 0, 0, 0)
    time.sleep(0.03)
    user32.keybd_event(vk, 0, 2, 0)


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


def detect_gesture(frame, history_x, history_y):
    ycrcb = cv2.cvtColor(frame, cv2.COLOR_BGR2YCrCb)
    mask = cv2.inRange(ycrcb, np.array([0, 133, 77]), np.array([255, 173, 127]))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, kernel)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return None
    largest = max(contours, key=cv2.contourArea)
    area = cv2.contourArea(largest)
    if area < 9000:
        return None

    m = cv2.moments(largest)
    if m['m00'] == 0:
        return None
    cx = m['m10'] / m['m00'] / max(1, frame.shape[1])
    cy = m['m01'] / m['m00'] / max(1, frame.shape[0])
    history_x.append(cx)
    history_y.append(cy)

    if len(history_x) >= 8:
        dx = history_x[-1] - history_x[0]
        dy = history_y[-1] - history_y[0]
        if dx > 0.24:
            history_x.clear()
            return 'swipe_right'
        if dx < -0.24:
            history_x.clear()
            return 'swipe_left'
        if dy < -0.22:
            history_y.clear()
            return 'vol_up'
        if dy > 0.22:
            history_y.clear()
            return 'vol_down'

    hull = cv2.convexHull(largest, returnPoints=False)
    if hull is not None and len(hull) > 3:
        try:
            defects = cv2.convexityDefects(largest, hull)
        except Exception:
            defects = None
        fingers = 0
        if defects is not None:
            rows = np.asarray(defects).reshape(-1, 4)
            for row in rows:
                d = int(row[3])
                if d > 12000:
                    fingers += 1
        if fingers >= 4:
            return 'palm'
        if fingers == 1:
            return 'peace'
        if fingers == 0 and area > 12000:
            return 'fist'
    return None


def main():
    cap = cv2.VideoCapture(0, cv2.CAP_DSHOW)
    if not cap.isOpened():
        cap = cv2.VideoCapture(0)
    if not cap.isOpened():
        sys.stderr.write('No webcam available\n')
        sys.stderr.flush()
        sys.exit(1)

    print(json.dumps({'ok': True, 'ready': True, 'port': PORT}), flush=True)
    history_x = collections.deque(maxlen=10)
    history_y = collections.deque(maxlen=10)
    cooldowns = {}
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                time.sleep(0.1)
                continue
            frame = cv2.flip(frame, 1)
            try:
                g = detect_gesture(frame, history_x, history_y)
            except Exception:
                g = None
            now = time.time()
            if g and now - cooldowns.get(g, 0) > 2.2:
                cooldowns[g] = now
                if g == 'palm':
                    post_activate()
                elif g == 'peace':
                    press_vk(VK_MEDIA_PLAY_PAUSE)
                elif g == 'swipe_right':
                    press_vk(VK_MEDIA_NEXT_TRACK)
                elif g == 'swipe_left':
                    press_vk(VK_MEDIA_PREV_TRACK)
                elif g == 'vol_up':
                    press_vk(VK_VOLUME_UP)
                    press_vk(VK_VOLUME_UP)
                elif g == 'vol_down':
                    press_vk(VK_VOLUME_DOWN)
                    press_vk(VK_VOLUME_DOWN)
                elif g == 'fist':
                    user32.LockWorkStation()
            time.sleep(0.05)
    finally:
        cap.release()


if __name__ == '__main__':
    main()
