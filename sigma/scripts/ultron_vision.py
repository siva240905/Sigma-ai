"""Ultron Biometric Sentinel & Webcam Vision helper for Sigma PC."""

import json
import os
import sys
import time
import cv2
import numpy as np

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
YUNET_PATH = os.path.join(SCRIPT_DIR, 'face_detection_yunet_2023mar.onnx')

OP = sys.argv[1] if len(sys.argv) > 1 else 'status'
DATA_DIR = sys.argv[2] if len(sys.argv) > 2 else os.getcwd()
if OP.endswith('data') or os.path.isdir(OP):
    DATA_DIR, OP = OP, (sys.argv[2] if len(sys.argv) > 2 else 'status')
PROFILE_PATH = os.path.join(DATA_DIR, 'face_profile.npz')
SNAP_PATH = os.path.join(DATA_DIR, 'webcam_snap.jpg')


def _detect_faces(frame):
    """Detect face boxes (x, y, w, h) via YuNet ONNX, Haar Cascade, or YCrCb contour fallback."""
    h_img, w_img = frame.shape[:2]
    boxes = []
    if os.path.exists(YUNET_PATH) and hasattr(cv2, 'FaceDetectorYN'):
        det = cv2.FaceDetectorYN.create(YUNET_PATH, '', (w_img, h_img), 0.72)
        _, faces = det.detect(frame)
        if faces is not None:
            for row in faces:
                x = max(0, int(row[0]))
                y = max(0, int(row[1]))
                bw = min(w_img - x, int(row[2]))
                bh = min(h_img - y, int(row[3]))
                if bw >= 48 and bh >= 48:
                    boxes.append((x, y, bw, bh))
            if boxes:
                return boxes

    cascade_cls = getattr(cv2, 'CascadeClassifier', None)
    if cascade_cls is not None and hasattr(cv2, 'data'):
        xml_path = os.path.join(cv2.data.haarcascades, 'haarcascade_frontalface_default.xml')
        if os.path.exists(xml_path):
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            detected = cascade_cls(xml_path).detectMultiScale(gray, 1.2, 5, minSize=(60, 60))
            if len(detected) > 0:
                return [(int(x), int(y), int(w), int(h)) for (x, y, w, h) in detected]

    ycrcb = cv2.cvtColor(frame, cv2.COLOR_BGR2YCrCb)
    mask = cv2.inRange(ycrcb, np.array([0, 133, 77]), np.array([255, 173, 127]))
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in contours:
        if cv2.contourArea(c) >= 6000:
            x, y, bw, bh = cv2.boundingRect(c)
            if 0.6 <= bw / max(1, bh) <= 1.5:
                boxes.append((x, y, bw, bh))
    return boxes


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
    frames, err = _capture_frames(samples_needed * 2, 0.14)
    if not frames:
        return {'ok': False, 'error': err}
    embeddings = []
    for f in frames:
        faces = _detect_faces(f)
        if faces:
            gray = cv2.cvtColor(f, cv2.COLOR_BGR2GRAY)
            x, y, w, h = max(faces, key=lambda r: r[2] * r[3])
            crop = gray[y:y+h, x:x+w]
            if crop.size > 0:
                embeddings.append(_preprocess(crop))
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
    frames, err = _capture_frames(4, 0.12)
    if not frames:
        return {'ok': False, 'enrolled': True, 'error': err}
    best_score = 0.0
    face_seen = False
    for f in frames:
        faces = _detect_faces(f)
        if faces:
            gray = cv2.cvtColor(f, cv2.COLOR_BGR2GRAY)
            x, y, w, h = max(faces, key=lambda r: r[2] * r[3])
            crop = gray[y:y+h, x:x+w]
            if crop.size > 0:
                face_seen = True
                vec = _preprocess(crop)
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
