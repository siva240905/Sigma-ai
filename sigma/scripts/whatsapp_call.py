"""WhatsApp AI Call & Screening helper for Sigma PC (pre-warmed daemon, echo-safe barge-in, 700ms streaming STT)."""

import argparse
import base64
import io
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

SAMPLE_RATE = 16000


def _emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()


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


def _pcm_to_wav_b64(pcm_float_mono, sr_rate=SAMPLE_RATE):
    pcm_i16 = np.clip(pcm_float_mono * 32767.0, -32768, 32767).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr_rate)
        wf.writeframes(pcm_i16.tobytes())
    return base64.b64encode(buf.getvalue()).decode('ascii')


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
            info = sd.query_devices(dev_idx, kind='output') if dev_idx is None else sd.query_devices(dev_idx)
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

    t_main = threading.Thread(target=play_on, args=(None,), daemon=True)
    threads.append(t_main)
    t_main.start()

    for idx, _name in vcables[:1]:
        t_vc = threading.Thread(target=play_on, args=(idx,), daemon=True)
        threads.append(t_vc)
        t_vc.start()

    for t in threads:
        t.join(timeout=45)

    return {'ok': len(errors) == 0 or not threads, 'vcables': [n for _, n in vcables], 'errors': errors}


def mode_listen_reply(timeout_s=10.0, silence_ms=700):
    block_dur = 0.1
    block_samples = int(SAMPLE_RATE * block_dur)
    chunks = []
    silence_limit = max(0.45, float(silence_ms) / 1000.0)

    with sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype='float32', blocksize=block_samples) as stream:
        ambient_rms = []
        for _ in range(2):
            buf, _ = stream.read(block_samples)
            ambient_rms.append(float(np.sqrt(np.mean(buf ** 2))))
        base_rms = max(0.007, float(np.median(ambient_rms)) if ambient_rms else 0.01)
        speech_thresh = max(0.016, base_rms * 2.3)

        started_at = time.monotonic()
        speech_started = False
        last_voice_at = started_at
        max_total = max(2.5, float(timeout_s))

        while True:
            now = time.monotonic()
            if now - started_at > max_total and not speech_started:
                break
            if speech_started and (now - last_voice_at >= silence_limit or now - started_at > max_total + 5.0):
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

    pcm = np.concatenate(chunks, axis=0)[:, 0]
    audio_b64 = _pcm_to_wav_b64(pcm, SAMPLE_RATE)

    tmp_fd, tmp_wav = tempfile.mkstemp(suffix='.wav')
    os.close(tmp_fd)
    transcript = ''
    try:
        pcm_i16 = np.clip(pcm * 32767.0, -32768, 32767).astype(np.int16)
        with wave.open(tmp_wav, 'wb') as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(SAMPLE_RATE)
            wf.writeframes(pcm_i16.tobytes())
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
        'audioBase64': audio_b64,
    }


def run_daemon_loop():
    stop_evt = threading.Event()
    active_lock = threading.Lock()
    vcables = find_virtual_cable_output_devices()
    ambient_baseline = {'rms': 0.01}

    # Quick mic calibration once during pre-warm (zero runtime delay at pickup!)
    try:
        block = int(SAMPLE_RATE * 0.1)
        with sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype='float32', blocksize=block) as s:
            samples = [float(np.sqrt(np.mean(s.read(block)[0] ** 2))) for _ in range(3)]
            ambient_baseline['rms'] = max(0.007, float(np.median(samples)))
    except Exception:
        pass

    _emit({'event': 'ready', 'vcables': [n for _, n in vcables], 'ambientRms': round(ambient_baseline['rms'], 4)})

    def handle_play(cmd_id, wav_path, allow_barge_in):
        if not wav_path or not os.path.exists(wav_path):
            _emit({'event': 'play_done', 'id': cmd_id, 'ok': False, 'error': 'Audio file not found'})
            return
        try:
            data, sr_rate = sf.read(wav_path, dtype='float32')
        except Exception as err:
            _emit({'event': 'play_done', 'id': cmd_id, 'ok': False, 'error': str(err)})
            return
        if data.size == 0:
            _emit({'event': 'play_done', 'id': cmd_id, 'ok': False, 'error': 'Empty audio'})
            return

        mono = data[:, 0] if data.ndim > 1 else data
        dur_s = len(mono) / float(sr_rate)

        def _env_at(t_sec):
            if not allow_barge_in or t_sec < 0 or t_sec >= dur_s:
                return 0.0
            i0 = max(0, int((t_sec - 0.12) * sr_rate))
            i1 = min(len(mono), int((t_sec + 0.05) * sr_rate))
            if i1 <= i0:
                return 0.0
            return float(np.sqrt(np.mean(mono[i0:i1] ** 2)))

        try:
            info = sd.query_devices(None, kind='output')
            def_sr = int(info.get('default_samplerate') or sr_rate)
            play_data, target_sr = _resample_if_needed(data, sr_rate, def_sr)
            max_ch = int(info.get('max_output_channels') or 1)
            if play_data.ndim == 1 and max_ch >= 2:
                play_data = np.column_stack([play_data, play_data])
            elif play_data.ndim > 1 and play_data.shape[1] > max_ch:
                play_data = play_data[:, :max_ch]
        except Exception as err:
            _emit({'event': 'play_done', 'id': cmd_id, 'ok': False, 'error': str(err)})
            return

        barge_triggered = False
        played_from_ms = 0
        t_start = time.monotonic()

        with active_lock:
            stop_evt.clear()
            try:
                sd.play(play_data, samplerate=target_sr, blocking=False)
                # Also mirror to VB-Cable if present (note sounddevice single active stream unless separate OutputStream; prefer primary)
                if allow_barge_in:
                    block = int(SAMPLE_RATE * 0.08)
                    loud_streak = 0
                    with sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype='float32', blocksize=block) as mic:
                        while not stop_evt.is_set():
                            elapsed = time.monotonic() - t_start
                            if elapsed >= dur_s + 0.12:
                                break
                            buf, _ = mic.read(block)
                            mic_rms = float(np.sqrt(np.mean(buf ** 2)))
                            self_env = _env_at(elapsed)
                            # Echo-aware threshold: caller speech must clearly rise above acoustic speaker bleed
                            thresh = max(0.022, ambient_baseline['rms'] * 2.5, self_env * 0.82 + 0.018)
                            # Ignore initial 350ms to prevent speaker click transient
                            if elapsed > 0.35 and mic_rms >= thresh:
                                loud_streak += 1
                                if loud_streak >= 3:
                                    barge_triggered = True
                                    played_from_ms = int(elapsed * 1000)
                                    sd.stop()
                                    _emit({'event': 'barge_in', 'id': cmd_id, 'at_ms': played_from_ms})
                                    break
                            else:
                                loud_streak = 0
                else:
                    while not stop_evt.is_set() and (time.monotonic() - t_start) < dur_s + 0.1:
                        time.sleep(0.06)
            finally:
                try:
                    sd.stop()
                except Exception:
                    pass

        _emit({
            'event': 'play_done',
            'id': cmd_id,
            'ok': True,
            'barge_in': barge_triggered,
            'stopped': stop_evt.is_set(),
            'elapsed_ms': int((time.monotonic() - t_start) * 1000),
            'vcables': [n for _, n in vcables],
        })

    def handle_listen_stream(cmd_id, max_wait_s=10.0, silence_ms=700):
        block_dur = 0.08
        block_samples = int(SAMPLE_RATE * block_dur)
        silence_limit = max(0.45, float(silence_ms) / 1000.0)
        chunks = []
        speech_started = False
        reply_start_ms = None
        last_voice_at = time.monotonic()
        last_partial_at = 0.0
        started_at = time.monotonic()

        with active_lock:
            stop_evt.clear()
            try:
                with sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype='float32', blocksize=block_samples) as mic:
                    cal = [float(np.sqrt(np.mean(mic.read(block_samples)[0] ** 2))) for _ in range(2)]
                    base_rms = max(0.007, float(np.median(cal)))
                    thresh = max(0.016, base_rms * 2.25)

                    while not stop_evt.is_set():
                        now = time.monotonic()
                        if not speech_started and (now - started_at) >= float(max_wait_s):
                            break
                        if speech_started and ((now - last_voice_at) >= silence_limit or (now - started_at) >= float(max_wait_s) + 8.0):
                            break
                        buf, _ = mic.read(block_samples)
                        rms = float(np.sqrt(np.mean(buf ** 2)))
                        if rms >= thresh:
                            if not speech_started:
                                speech_started = True
                                reply_start_ms = int((now - started_at) * 1000)
                                _emit({'event': 'speech_start', 'id': cmd_id, 'at_ms': reply_start_ms})
                            last_voice_at = now
                            chunks.append(buf.copy())
                        elif speech_started:
                            chunks.append(buf.copy())

                        # Emit streaming partial audio every ~1.3s while user is still speaking
                        if speech_started and chunks and (now - last_partial_at) >= 1.3 and (now - last_voice_at) < 0.45:
                            last_partial_at = now
                            pcm_part = np.concatenate(chunks, axis=0)[:, 0]
                            if len(pcm_part) >= int(SAMPLE_RATE * 0.9):
                                _emit({'event': 'partial_audio', 'id': cmd_id, 'audioBase64': _pcm_to_wav_b64(pcm_part, SAMPLE_RATE)})
            except Exception as err:
                _emit({'event': 'listen_done', 'id': cmd_id, 'ok': False, 'heard': False, 'error': str(err)})
                return

        if not speech_started or not chunks or stop_evt.is_set():
            _emit({'event': 'listen_done', 'id': cmd_id, 'ok': True, 'heard': False, 'stopped': stop_evt.is_set()})
            return

        pcm = np.concatenate(chunks, axis=0)[:, 0]
        _emit({
            'event': 'listen_done',
            'id': cmd_id,
            'ok': True,
            'heard': True,
            'audioBase64': _pcm_to_wav_b64(pcm, SAMPLE_RATE),
            'reply_start_ms': reply_start_ms or 0,
            'duration_ms': int((len(pcm) / float(SAMPLE_RATE)) * 1000),
        })

    def handle_ring_listen(cmd_id, timeout_s=0.6):
        block_samples = int(SAMPLE_RATE * 0.08)
        heard_hello = False
        with active_lock:
            stop_evt.clear()
            try:
                with sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype='float32', blocksize=block_samples) as mic:
                    thresh = max(0.020, ambient_baseline['rms'] * 2.8)
                    hits = 0
                    t0 = time.monotonic()
                    while not stop_evt.is_set() and (time.monotonic() - t0) < float(timeout_s):
                        buf, _ = mic.read(block_samples)
                        rms = float(np.sqrt(np.mean(buf ** 2)))
                        if rms >= thresh:
                            hits += 1
                            if hits >= 2:
                                heard_hello = True
                                break
                        else:
                            hits = 0
            except Exception:
                pass
        _emit({'event': 'ring_listen_done', 'id': cmd_id, 'heard_hello': heard_hello})

    worker_thread = None
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception:
            continue
        op = cmd.get('op', '')
        cid = cmd.get('id', '')
        if op == 'quit':
            stop_evt.set()
            try:
                sd.stop()
            except Exception:
                pass
            _emit({'event': 'bye'})
            break
        if op == 'stop':
            stop_evt.set()
            try:
                sd.stop()
            except Exception:
                pass
            _emit({'event': 'stopped', 'id': cid})
            continue

        # Cancel any prior in-flight audio op cleanly before starting new one
        stop_evt.set()
        try:
            sd.stop()
        except Exception:
            pass
        if worker_thread and worker_thread.is_alive():
            worker_thread.join(timeout=1.5)

        if op == 'play':
            worker_thread = threading.Thread(
                target=handle_play,
                args=(cid, cmd.get('wav', ''), bool(cmd.get('allow_barge_in', True))),
                daemon=True,
            )
            worker_thread.start()
        elif op == 'listen_stream':
            worker_thread = threading.Thread(
                target=handle_listen_stream,
                args=(cid, float(cmd.get('max_wait_s', 10.0)), int(cmd.get('silence_ms', 700))),
                daemon=True,
            )
            worker_thread.start()
        elif op == 'ring_listen':
            worker_thread = threading.Thread(
                target=handle_ring_listen,
                args=(cid, float(cmd.get('timeout', 0.5))),
                daemon=True,
            )
            worker_thread.start()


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
    parser.add_argument('--mode', required=True, choices=['speak_wav', 'listen_reply', 'find_windows', 'daemon'])
    parser.add_argument('--wav', default='')
    parser.add_argument('--timeout', type=float, default=10.0)
    parser.add_argument('--silence-ms', type=int, default=700)
    args = parser.parse_args()

    if args.mode == 'daemon':
        run_daemon_loop()
        return

    if args.mode == 'speak_wav':
        res = mode_speak_wav(args.wav)
    elif args.mode == 'listen_reply':
        res = mode_listen_reply(args.timeout, args.silence_ms)
    else:
        res = mode_find_windows()

    _emit(res)


if __name__ == '__main__':
    main()
