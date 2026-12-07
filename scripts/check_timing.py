"""Check every chart in the library against its audio, with no model.

For each song: slide the chart's "singing happens here" signal against the
audio's vocal-band onset curve. The lag that correlates best is the chart's
error. Repeating it per window shows whether that error is constant (a GAP
problem, one tap fixes it) or growing (a BPM problem, unfixable by gap).

A peak below ~3 standard deviations above the mean is noise, and its lag is
reported as unreliable rather than quietly believed.
"""
import os, re, struct, math, subprocess, sys, json
from concurrent.futures import ProcessPoolExecutor

LIBRARY = os.path.expanduser('~/songs')
FRAME, SR = 0.02, 16000
BLOCK = int(SR * FRAME)
SEARCH = 2.0            # +-2 s
WINDOW = 30.0
MIN_SIGMA = 3.0
AUDIO_EXT = ('.mp3', '.m4a', '.ogg', '.opus', '.wav')


def read_chart(folder):
    txts = [f for f in os.listdir(folder) if f.lower().endswith('.txt')]
    if not txts:
        raise ValueError('no .txt')
    raw = open(os.path.join(folder, sorted(txts)[0]), encoding='utf-8-sig',
               errors='replace').read().splitlines()
    h = {}
    for l in raw:
        if l.startswith('#') and ':' in l:
            k, v = l[1:].split(':', 1)
            h[k.upper()] = v.strip()
    bpm = float(h['BPM'].replace(',', '.'))
    if bpm <= 0:
        raise ValueError('bad BPM')
    gap = float(h.get('GAP', '0').replace(',', '.')) / 1000
    bd = 60.0 / (bpm * 4)
    notes = [(int(p[1]), int(p[2]))
             for p in (l.split() for l in raw if re.match(r'^[:*FRG] ', l))
             if len(p) >= 3]
    if not notes:
        raise ValueError('no notes')
    name = h.get('MP3') or h.get('AUDIO')
    path = os.path.join(folder, name) if name else None
    if not path or not os.path.exists(path):
        cands = [f for f in os.listdir(folder) if f.lower().endswith(AUDIO_EXT)]
        if not cands:
            raise ValueError('no audio')
        path = os.path.join(folder, sorted(cands)[0])
    return path, [(gap + b * bd, gap + (b + d) * bd) for b, d in notes]


def envelope(path):
    pcm = subprocess.run(
        ['ffmpeg', '-v', 'error', '-i', path, '-af', 'highpass=f=300,lowpass=f=3400',
         '-ac', '1', '-ar', str(SR), '-f', 's16le', '-'],
        capture_output=True, timeout=180).stdout
    n = len(pcm) // 2
    if n < SR:
        raise ValueError('audio too short / undecodable')
    s = struct.unpack(f'<{n}h', pcm)
    env = []
    for i in range(0, n - BLOCK, BLOCK):
        acc = 0
        for j in range(i, i + BLOCK, 4):
            acc += s[j] * s[j]
        env.append(math.sqrt(acc / (BLOCK / 4)))
    onset = [0.0] + [max(0.0, env[i] - env[i - 1]) for i in range(1, len(env))]
    return env, onset


def z(xs):
    m = sum(xs) / len(xs)
    v = math.sqrt(sum((x - m) ** 2 for x in xs) / len(xs)) or 1.0
    return [(x - m) / v for x in xs]


def correlate(sig, ref, centre, span):
    best, vals = None, []
    for lag in range(centre - span, centre + span + 1):
        acc = n = 0
        for i, r in enumerate(ref):
            j = i + lag
            if 0 <= j < len(sig):
                acc += sig[j] * r
                n += 1
        sc = acc / n if n else 0.0
        vals.append(sc)
        if best is None or sc > best[0]:
            best = (sc, lag)
    mean = sum(vals) / len(vals)
    sd = math.sqrt(sum((v - mean) ** 2 for v in vals) / len(vals)) or 1e-9
    return best[1], (best[0] - mean) / sd


def analyse(folder):
    name = os.path.basename(folder)
    try:
        path, notes = read_chart(folder)
        env, onset = envelope(path)
    except Exception as exc:                      # noqa: BLE001 - report, never crash the scan
        return {'song': name, 'error': str(exc)[:60]}

    frames = len(env)
    mask = [0.0] * frames
    pulse = [0.0] * frames
    for s, e in notes:
        a = int(s / FRAME)
        b = min(int(e / FRAME), frames - 1)
        if 0 <= a < frames:
            pulse[a] = 1.0
            for k in range(a, b + 1):
                mask[k] = 1.0
    if sum(mask) < frames * 0.03:
        return {'song': name, 'error': 'chart covers almost none of the audio'}

    span = int(SEARCH / FRAME)
    env_z, onset_z = z(env), z(onset)
    lag_e, sig_e = correlate(env_z, z(mask), 0, span)
    lag_o, sig_o = correlate(onset_z, z(pulse), 0, span)
    # keep whichever signal locked on more convincingly
    lag, sigma, how = ((lag_o, sig_o, 'onsets') if sig_o >= sig_e else (lag_e, sig_e, 'energy'))

    w = int(WINDOW / FRAME)
    series = []
    for start in range(0, max(1, frames - w), w):
        sub_mask = mask[start:start + w]
        if sum(sub_mask) < w * 0.10:
            continue
        lo = max(0, start - span)
        sub = env_z[lo:start + w + span]
        l, s2 = correlate(sub, z(sub_mask), start - lo, span)
        if s2 >= MIN_SIGMA:
            series.append((round(start * FRAME, 1), round((l - (start - lo)) * FRAME, 3)))

    out = {'song': name, 'lag': round(lag * FRAME, 3), 'sigma': round(sigma, 2),
           'how': how, 'windows': len(series)}
    if len(series) >= 3:
        lags = [v for _, v in series]
        out['spread'] = round(max(lags) - min(lags), 3)
        out['trend'] = round(lags[-1] - lags[0], 3)
        out['series'] = series
    return out


if __name__ == '__main__':
    folders = sorted(os.path.join(LIBRARY, d) for d in os.listdir(LIBRARY)
                     if os.path.isdir(os.path.join(LIBRARY, d)))
    results = []
    with ProcessPoolExecutor() as pool:
        for i, r in enumerate(pool.map(analyse, folders), 1):
            results.append(r)
            print(f'\r{i}/{len(folders)}', end='', file=sys.stderr, flush=True)
    print('', file=sys.stderr)
    json.dump(results, open('scan.json', 'w'), ensure_ascii=False, indent=1)
    print(f'wrote scan.json ({len(results)} songs)')
