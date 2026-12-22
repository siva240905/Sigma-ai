"""Ultron Meeting Scribe: Microphone WAV Recorder for Sigma PC."""

import os
import signal
import sys
import time
import numpy as np
import sounddevice as sd
import soundfile as sf

OUT_PATH = sys.argv[1]
SAMPLE_RATE = 16000
chunks = []
running = True


def handle_stop(signum, frame):
    global running
    running = False


signal.signal(signal.SIGTERM, handle_stop)
signal.signal(signal.SIGINT, handle_stop)


def callback(indata, frames, time_info, status):
    if running:
        chunks.append(indata.copy())


os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
try:
    with sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype='float32', callback=callback):
        while running:
            time.sleep(0.15)
finally:
    if chunks:
        audio = np.concatenate(chunks, axis=0)
        sf.write(OUT_PATH, audio, SAMPLE_RATE)
