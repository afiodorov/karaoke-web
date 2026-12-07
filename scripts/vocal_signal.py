"""A third, vocal-selective alignment signal, still with no model.

Lead vocals are mixed to the centre, so they live in mid = (L+R)/2 and largely
cancel in side = (L-R)/2. Guitars, keys, reverb and stereo pads survive in both.
Subtracting the side energy from the mid energy, inside the vocal band, leaves a
curve that tracks singing far more selectively than plain band energy — which is
what the two earlier methods fought over.
"""
import os, struct, subprocess, math

FRAME, SR = 0.02, 16000
BLOCK = int(SR * FRAME)


def vocalness(path):
    pcm = subprocess.run(
        ['ffmpeg', '-v', 'error', '-i', path, '-af', 'highpass=f=300,lowpass=f=3400',
         '-ac', '2', '-ar', str(SR), '-f', 's16le', '-'],
        capture_output=True, timeout=240).stdout
    n = len(pcm) // 2
    s = struct.unpack(f'<{n}h', pcm)
    mid_env, side_env = [], []
    step = 4                                   # every 4th frame pair is plenty
    for i in range(0, n - BLOCK * 2, BLOCK * 2):
        m = sd = 0
        for j in range(i, i + BLOCK * 2, 2 * step):
            l, r = s[j], s[j + 1]
            mv = (l + r) / 2
            sv = (l - r) / 2
            m += mv * mv
            sd += sv * sv
        cnt = BLOCK / step
        mid_env.append(math.sqrt(m / cnt))
        side_env.append(math.sqrt(sd / cnt))
    stereo = sum(side_env) > sum(mid_env) * 0.01
    # Scale side to mid so the subtraction is about *shape*, not absolute level.
    k = (sum(mid_env) / sum(side_env)) if sum(side_env) else 0.0
    voc = [max(0.0, m - 0.6 * k * sdv) for m, sdv in zip(mid_env, side_env)]
    return voc, stereo
