"""WhatsApp AI Call & Screening helper for Sigma PC (audio I/O, virtual-cable routing, reply STT, Win32 windows)."""

import argparse
import base64
import json
import os
import sys
import tempfile
import threading
import time
import wave

import numpy as np
import sounddevice as sd
import soundfile as sf
import speech_recognition as sr
import win32gui


def _resample_if_needed(data, src_sr, dst_sr):
    if src_sr == dst_sr or len(data) == 0:
        return data, src_sr
    ratio = float(dst_sr) / float(src_sr)
    n_out = max(1, int(round(len(data) * ratio)))
    x_old = np.linspace(0.0, 1.0, len(data), endpoint=False)
    x_new = np.linspace(0.0, 1.0, n_out, endpoint=False)
    if data.ndim == 1:
        return np.interp(x_new, x_old, data).astype(np.float32), dst_sr
    cols = [np.interp(x_new, x_old, data[:, ch]) for ch in range(data.shape[1])]
    return np.column_stack(cols).astype(np.float32), dst_sr


def find_virtual_cable_output_devices():
    matches = []
    try:
        for idx, dev in enumerate(sd.query_devices()):
            if dev.get('max_output_channels', 0) <= 0:
                continue
            name = str(dev.get('name', '')).lower()
            if any(tok in name for tok in ('cable input', 'vb-audio', 'voicemeeter input')):
                matches.append((idx, dev.get('name', '')))
    except Exception:
        pass
    return matches


def mode_speak_wav(wav_path):
    if not wav_path or not os.path.exists(wav_path):
        return {'ok': False, 'error': 'Audio file not found'}

    data, sr_rate = sf.read(wav_path, dtype='float32')
    if data.size == 0:
        return {'ok': False, 'error': 'Empty audio file'}

    vcables = find_virtual_cable_output_devices()
    threads = []
    errors = []

    def play_on(dev_idx=None):
        try:
            play_data = data
            target_sr = sr_rate
            if dev_idx is not None:
                info = sd.query_devices(dev_idx)
                def_sr = int(info.get('default_samplerate') or sr_rate)
                play_data, target_sr = _resample_if_needed(data, sr_rate, def_sr)
                max_ch = int(info.get('max_output_channels') or 1)
                if play_data.ndim == 1 and max_ch >= 2:
                    play_data = np.column_stack([play_data, play_data])
                elif play_data.ndim > 1 and play_data.shape[1] > max_ch:
                    play_data = play_data[:, :max_ch]
            sd.play(play_data, samplerate=target_sr, device=dev_idx, blocking=True)
        except Exception as err:
            errors.append(str(err))

    # Primary speaker output (works cleanly on laptop mic / speakerphone too)
    t_main = threading.Thread(target=play_on, args=(None,), daemon=True)
    threads.append(t_main)
    t_main.start()

    # Optional virtual cable output so direct WhatsApp virtual mic gets clean audio if configured
    for idx, _name in vcables[:1]:
        t_vc = threading.Thread(target=play_on, args=(idx,), daemon=True)
        threads.append(t_vc)
        t_vc.start()

    for t in threads:
        t.join(timeout=45)

    return {'ok': len(errors) == 0 or not threads, 'vcables': [n for _, n in vcables], 'errors': errors}


def mode_listen_reply(timeout_s=7.5):
    sample_rate = 16000
    block_dur = 0.1
    block_samples = int(sample_rate * block_dur)
    chunks = []

    with sd.InputStream(samplerate=sample_rate, channels=1, dtype='float32', blocksize=block_samples) as stream:
        # Brief ambient calibration (~0.35s)
        ambient_rms = []
        for _ in range(3):
            buf, _ = stream.read(block_samples)
            ambient_rms.append(float(np.sqrt(np.mean(buf ** 2))))
        base_rms = max(0.008, float(np.median(ambient_rms)) if ambient_rms else 0.01)
        speech_thresh = max(0.018, base_rms * 2.4)

        started_at = time.monotonic()
        speech_started = False
        last_voice_at = started_at
        max_total = max(3.5, float(timeout_s))

        while True:
            now = time.monotonic()
            if now - started_at > max_total and not speech_started:
                break
            if speech_started and (now - last_voice_at > 1.55 or now - started_at > max_total + 4.5):
                break
            buf, _ = stream.read(block_samples)
            rms = float(np.sqrt(np.mean(buf ** 2)))
            if rms >= speech_thresh:
                if not speech_started:
                    speech_started = True
                last_voice_at = time.monotonic()
                chunks.append(buf.copy())
            elif speech_started:
                chunks.append(buf.copy())

    if not speech_started or not chunks:
        return {'ok': True, 'heard': False, 'transcript': '', 'audioBase64': ''}

    pcm = np.concatenate(chunks, axis=0)
    pcm_i16 = np.clip(pcm[:, 0] * 32767.0, -32768, 32767).astype(np.int16)

    tmp_fd, tmp_wav = tempfile.mkstemp(suffix='.wav')
    os.close(tmp_fd)
    transcript = ''
    audio_b64 = ''
    try:
        with wave.open(tmp_wav, 'wb') as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(sample_rate)
            wf.writeframes(pcm_i16.tobytes())

        with open(tmp_wav, 'rb') as f:
            audio_b64 = base64.b64encode(f.read()).decode('ascii')

        rec = sr.Recognizer()
        with sr.AudioFile(tmp_wav) as src:
            audio_data = rec.record(src)
        for lang in ('en-IN', 'ta-IN'):
            try:
                text = rec.recognize_google(audio_data, language=lang)
                if text and text.strip():
                    transcript = text.strip()
                    break
            except Exception:
                pass
    finally:
        try:
            os.remove(tmp_wav)
        except Exception:
            pass

    return {
        'ok': True,
        'heard': True,
        'transcript': transcript,
        'audioBase64': audio_b64 if not transcript else '',
    }


def mode_find_windows():
    wins = []

    def enum_cb(hwnd, _):
        if not win32gui.IsWindowVisible(hwnd):
            return
        title = win32gui.GetWindowText(hwnd) or ''
        cls = win32gui.GetClassName(hwnd) or ''
        if 'whatsapp' in title.lower() or 'whatsapp' in cls.lower():
            try:
                rect = win32gui.GetWindowRect(hwnd)
                w = max(0, rect[2] - rect[0])
                h = max(0, rect[3] - rect[1])
                if w > 80 and h > 60:
                    wins.append({
                        'hwnd': int(hwnd),
                        'title': title,
                        'class': cls,
                        'bounds': list(rect),
                        'area': w * h,
                    })
            except Exception:
                pass

    win32gui.EnumWindows(enum_cb, None)
    return {'ok': True, 'windows': wins}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--mode', required=True, choices=['speak_wav', 'listen_reply', 'find_windows'])
    parser.add_argument('--wav', default='')
    parser.add_argument('--timeout', type=float, default=7.5)
    args = parser.parse_args()

    if args.mode == 'speak_wav':
        res = mode_speak_wav(args.wav)
    elif args.mode == 'listen_reply':
        res = mode_listen_reply(args.timeout)
    else:
        res = mode_find_windows()

    sys.stdout.write(json.dumps(res, ensure_ascii=False) + '\n')
    sys.stdout.flush()


if __name__ == '__main__':
    main()
