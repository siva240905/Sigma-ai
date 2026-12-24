"""OpenUltron-style Local Voiceprint Owner Lock helper for Sigma PC."""

import json
import os
import sys
import time
import numpy as np
import sounddevice as sd

OP = sys.argv[1] if len(sys.argv) > 1 else 'status'
DATA_DIR = sys.argv[2] if len(sys.argv) > 2 else os.getcwd()
if os.path.isdir(OP):
    DATA_DIR, OP = OP, (sys.argv[2] if len(sys.argv) > 2 else 'status')
VOICE_PATH = os.path.join(DATA_DIR, 'voice_profile.npz')
SAMPLE_RATE = 16000


def _extract_voiceprint(audio, sr=SAMPLE_RATE):
    mono = audio.flatten().astype(np.float32)
    if mono.size < sr // 2:
        return None
    frame_len = 512
    hop = 256
    feats = []
    window = np.hanning(frame_len).astype(np.float32)
    for start in range(0, len(mono) - frame_len, hop):
        chunk = mono[start:start + frame_len]
        rms = float(np.sqrt(np.mean(chunk * chunk)))
        if rms < 0.006:
            continue
        spec = np.abs(np.fft.rfft(chunk * window))
        log_spec = np.log1p(spec[:128])
        # Group into 32 spectral bands for speaker timbre robustness
        bands = log_spec.reshape(32, 4).mean(axis=1)
        zcr = float(np.mean(np.abs(np.diff(np.signbit(chunk)))))
        feats.append(np.concatenate([bands, [zcr * 4.0]]))
    if len(feats) < 8:
        return None
    mat = np.stack(feats)
    vec = np.concatenate([mat.mean(axis=0), mat.std(axis=0)]).astype(np.float32)
    norm = float(np.linalg.norm(vec))
    return vec / norm if norm > 1e-6 else None


def _record_audio(seconds=3.0):
    audio = sd.rec(int(seconds * SAMPLE_RATE), samplerate=SAMPLE_RATE, channels=1, dtype='float32')
    sd.wait()
    return audio


def enroll():
    try:
        audio = _record_audio(3.2)
    except Exception as err:
        return {'ok': False, 'error': f'Microphone unavailable: {err}'}
    vec = _extract_voiceprint(audio)
    if vec is None:
        return {'ok': False, 'error': 'No clear speech heard. Speak normally for 3 seconds while enrolling.'}
    os.makedirs(DATA_DIR, exist_ok=True)
    if os.path.exists(VOICE_PATH):
        prev = np.load(VOICE_PATH)['embeddings']
        embs = np.vstack([prev[-4:], vec[None, :]])
    else:
        embs = vec[None, :]
    np.savez(VOICE_PATH, embeddings=embs, enrolled_at=time.time())
    return {'ok': True, 'samples': int(embs.shape[0]), 'profile': VOICE_PATH}


def verify():
    if not os.path.exists(VOICE_PATH):
        return {'ok': False, 'enrolled': False, 'error': 'No voiceprint enrolled yet. Say "enroll voice" first.'}
    try:
        audio = _record_audio(2.5)
    except Exception as err:
        return {'ok': False, 'enrolled': True, 'error': f'Microphone unavailable: {err}'}
    vec = _extract_voiceprint(audio)
    if vec is None:
        return {'ok': True, 'enrolled': True, 'speech_detected': False, 'matched': False, 'similarity': 0.0, 'threshold': 0.86}
    stored = np.load(VOICE_PATH)['embeddings']
    score = float(np.max(stored @ vec))
    threshold = 0.86
    return {
        'ok': True,
        'enrolled': True,
        'speech_detected': True,
        'matched': score >= threshold,
        'similarity': round(score, 3),
        'threshold': threshold,
    }


def status():
    if not os.path.exists(VOICE_PATH):
        return {'ok': True, 'enrolled': False, 'samples': 0}
    data = np.load(VOICE_PATH)
    return {'ok': True, 'enrolled': True, 'samples': int(data['embeddings'].shape[0]), 'enrolled_at': float(data['enrolled_at'])}


def clear():
    if os.path.exists(VOICE_PATH):
        os.remove(VOICE_PATH)
    return {'ok': True, 'cleared': True}


if __name__ == '__main__':
    if OP == 'enroll':
        out = enroll()
    elif OP == 'verify':
        out = verify()
    elif OP == 'clear':
        out = clear()
    else:
        out = status()
    print(json.dumps(out))
