"""Ultron Audio Matrix: Procedural Sci-Fi Sound Synthesizer for Sigma PC."""

import json
import sys
import numpy as np
import sounddevice as sd

SR = 44100


def norm(a, peak=0.72):
    m = float(np.max(np.abs(a))) if len(a) else 1.0
    return (a / m) * peak if m > 1e-6 else a


def synth_repulsor():
    t = np.linspace(0, 0.65, int(SR * 0.65), False)
    freq = 180 + 1400 * (t / 0.65) ** 2.2
    sig = np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.exp(-2.5 * (0.65 - t))
    return norm(sig)


def synth_sonar():
    t = np.linspace(0, 0.85, int(SR * 0.85), False)
    sig = np.sin(2 * np.pi * 1180 * t) * np.exp(-4.5 * t)
    return norm(sig)


def synth_alarm():
    t = np.linspace(0, 0.75, int(SR * 0.75), False)
    sweep = 480 + 360 * np.sin(2 * np.pi * 4.0 * t)
    sig = np.sin(2 * np.pi * np.cumsum(sweep) / SR)
    return norm(sig, 0.65)


def synth_bass():
    t = np.linspace(0, 0.9, int(SR * 0.9), False)
    freq = 135 * np.exp(-3.2 * t) + 38
    sig = np.tanh(2.2 * np.sin(2 * np.pi * np.cumsum(freq) / SR)) * np.exp(-1.8 * t)
    return norm(sig)


def synth_servo():
    t = np.linspace(0, 0.28, int(SR * 0.28), False)
    freq = 280 + 520 * np.sin(np.pi * t / 0.28)
    sig = np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.hanning(len(t))
    return norm(sig)


def synth_glitch():
    n = int(SR * 0.32)
    rng = np.random.default_rng(42)
    sig = rng.uniform(-0.8, 0.8, n) * (np.sin(2 * np.pi * 24 * np.linspace(0, 0.32, n)) > 0)
    return norm(sig, 0.5)


def synth_boot():
    return norm(np.concatenate([synth_servo(), synth_bass() * 0.8, synth_sonar()]))


EFFECTS = {
    'repulsor': synth_repulsor,
    'sonar': synth_sonar,
    'alarm': synth_alarm,
    'bass': synth_bass,
    'servo': synth_servo,
    'glitch': synth_glitch,
    'boot': synth_boot,
}

if __name__ == '__main__':
    name = (sys.argv[1] if len(sys.argv) > 1 else 'boot').strip().lower()
    if name == 'list':
        print(json.dumps({'effects': list(EFFECTS.keys())}))
        sys.exit(0)
    fn = EFFECTS.get(name) or synth_boot
    wav = fn().astype(np.float32)
    sd.play(wav, SR)
    sd.wait()
    print(json.dumps({'ok': True, 'played': name}))
