"""Ultron Biometric Sentinel & Webcam Vision helper for Sigma PC."""

import json
import os
import sys
import time
import cv2
import numpy as np

OP = sys.argv[1] if len(sys.argv) > 1 else 'status'
DATA_DIR = sys.argv[2] if len(sys.argv) > 2 else os.getcwd()
if OP.endswith('data') or os.path.isdir(OP):
    DATA_DIR, OP = OP, (sys.argv[2] if len(sys.argv) > 2 else 'status')
PROFILE_PATH = os.path.join(DATA_DIR, 'face_profile.npz')
SNAP_PATH = os.path.join(DATA_DIR, 'webcam_snap.jpg')


def _get_cascade():
    path = os.path.join(cv2.data.haarcascades, 'haarcascade_frontalface_default.xml')
    return cv2.CascadeClassifier(path)


def _preprocess(gray_face):
    resized = cv2.resize(gray_face, (128, 128))
    vec = cv2.equalizeHist(resized).astype(np.float32).flatten()
    norm = np.linalg.norm(vec)
    return vec / norm if norm > 1e-6 else vec


def _capture_frames(count=4, delay=0.15):
    cap = cv2.VideoCapture(0, cv2.CAP_DSHOW)
    if not cap.isOpened():
        cap = cv2.VideoCapture(0)
    if not cap.isOpened():
        return None, 'No accessible webcam detected.'
    frames = []
    try:
        for _ in range(5):
            cap.read()
        for _ in range(count):
            ok, frame = cap.read()
            if ok and frame is not None:
                frames.append(frame)
            time.sleep(delay)
    finally:
        cap.release()
    if not frames:
        return None, 'Webcam opened but captured no frames.'
    return frames, ''


def enroll(samples_needed=4):
    cascade = _get_cascade()
    frames, err = _capture_frames(samples_needed * 2, 0.14)
    if not frames:
        return {'ok': False, 'error': err}
    embeddings = []
    for f in frames:
        gray = cv2.cvtColor(f, cv2.COLOR_BGR2GRAY)
        faces = cascade.detectMultiScale(gray, 1.2, 5, minSize=(60, 60))
        if len(faces) > 0:
            x, y, w, h = max(faces, key=lambda r: r[2] * r[3])
            embeddings.append(_preprocess(gray[y:y+h, x:x+w]))
            if len(embeddings) >= samples_needed:
                break
    if not embeddings:
        return {'ok': False, 'error': 'No face visible in front of the webcam.'}
    os.makedirs(DATA_DIR, exist_ok=True)
    np.savez(PROFILE_PATH, embeddings=np.stack(embeddings), enrolled_at=time.time())
    return {'ok': True, 'samples': len(embeddings), 'profile': PROFILE_PATH}


def verify():
    if not os.path.exists(PROFILE_PATH):
        return {'ok': False, 'enrolled': False, 'error': 'No biometric face enrolled yet. Say "enroll my face" first.'}
    data = np.load(PROFILE_PATH)
    stored = data['embeddings']
    cascade = _get_cascade()
    frames, err = _capture_frames(4, 0.12)
    if not frames:
        return {'ok': False, 'enrolled': True, 'error': err}
    best_score = 0.0
    face_seen = False
    for f in frames:
        gray = cv2.cvtColor(f, cv2.COLOR_BGR2GRAY)
        faces = cascade.detectMultiScale(gray, 1.2, 5, minSize=(60, 60))
        if len(faces) > 0:
            face_seen = True
            x, y, w, h = max(faces, key=lambda r: r[2] * r[3])
            vec = _preprocess(gray[y:y+h, x:x+w])
            scores = stored @ vec
            best_score = max(best_score, float(np.max(scores)))
    threshold = 0.78
    if not face_seen:
        return {'ok': True, 'enrolled': True, 'face_detected': False, 'matched': False, 'score': 0.0, 'similarity': 0.0, 'threshold': threshold}
    matched = best_score >= threshold
    return {'ok': True, 'enrolled': True, 'face_detected': True, 'matched': matched, 'score': round(best_score, 3), 'similarity': round(best_score, 3), 'threshold': threshold}


def snap():
    frames, err = _capture_frames(2, 0.1)
    if not frames:
        return {'ok': False, 'error': err}
    os.makedirs(DATA_DIR, exist_ok=True)
    cv2.imwrite(SNAP_PATH, frames[-1])
    return {'ok': True, 'path': SNAP_PATH}


def status():
    if not os.path.exists(PROFILE_PATH):
        return {'ok': True, 'enrolled': False, 'samples': 0}
    data = np.load(PROFILE_PATH)
    return {'ok': True, 'enrolled': True, 'samples': int(data['embeddings'].shape[0]), 'enrolled_at': float(data['enrolled_at'])}


def clear():
    if os.path.exists(PROFILE_PATH):
        os.remove(PROFILE_PATH)
    return {'ok': True, 'cleared': True}


if __name__ == '__main__':
    if OP == 'enroll':
        res = enroll()
    elif OP == 'verify':
        res = verify()
    elif OP == 'snap':
        res = snap()
    elif OP == 'clear':
        res = clear()
    else:
        res = status()
    print(json.dumps(res))
