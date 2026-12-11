#!/usr/bin/env python3
"""How far a chart is from its singing, measured against the isolated vocals.

check_timing.py does this against the whole mix, where a ballad's piano and a
crowd's applause look like singing too; it could not decide 63 of the 137
songs. Here the reference is Demucs's vocals stem, which the song pipeline
makes anyway, and on a test set that raised confidence on 8 songs of 10 and
recovered a planted 0.8 s error on 9 of 10 against 7 for the mix.

The method is check_timing's, in numpy so it can search ±15 s, not ±2 s: a
USDB chart is timed to one upload of the song, and when the download is a
different upload the intro can differ by seconds.

  1. A "singing happens here" curve from the chart, and the stem's loudness
     (and its onsets), on 20 ms frames.
  2. Slide one along the other. The best lag is the chart's error, and how far
     that peak stands above the rest, in standard deviations, is the
     confidence. Below ~3 it is noise.
  3. Repeat on 30 s windows around that lag. All windows agreeing means a GAP
     error, which one edit of #GAP fixes. A lag that grows across the song is a
     BPM error or a different edit, which no GAP can fix.

Only `verdict()` decides anything, and only "fix" is ever written without a
person: a confident lag that every window agrees with.

  python3 scripts/timing.py <vocals.wav> <chart.txt>      # prints the JSON
"""
import json
import re
import subprocess
import sys

import numpy as np

FRAME = 0.02
SR = 16000
WINDOW = 30.0
SEARCH = 15.0        # the whole-song search, seconds either way
WINDOW_SEARCH = 2.0  # each window, around the whole-song lag
MIN_SIGMA = 3.0      # below this a peak is noise

# verdict() thresholds: see its docstring.
FIX_SIGMA = 5.0
FIX_WINDOWS = 3
FIX_AGREE = 0.1
SUGGEST_SIGMA = 3.5
EDGE = 0.25        # a best lag this close to the end of its search is no peak
FAR_BETTER = 1.25  # a far lag must correlate this much better to be mentioned
NEGLIGIBLE = 0.08
DRIFT = 0.3        # windows further apart than this disagree: BPM, not GAP


def read_text(path):
    raw = open(path, 'rb').read()
    for enc in ('utf-8-sig', 'utf-8', 'cp1252', 'latin-1'):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode('latin-1', 'replace')


def chart_notes(path):
    """The sung stretches of a chart, in seconds: [(start, end), ...]."""
    headers, beats = {}, []
    for line in read_text(path).splitlines():
        if line.startswith('#') and ':' in line:
            key, value = line[1:].split(':', 1)
            headers[key.strip().upper()] = value.strip()
        elif line.startswith('E'):
            break
        elif re.match(r'^[:*FRG] ', line):
            parts = line.split()
            if len(parts) >= 3:
                try:
                    beats.append((int(parts[1]), int(parts[2])))
                except ValueError:
                    continue
    bpm = float(headers.get('BPM', '0').replace(',', '.') or 0)
    if bpm <= 0:
        raise ValueError('the chart has no BPM')
    if not beats:
        raise ValueError('the chart has no notes')
    gap = float(headers.get('GAP', '0').replace(',', '.') or 0) / 1000
    beat = 60.0 / (bpm * 4)
    return [(gap + b * beat, gap + (b + d) * beat) for b, d in beats]


def envelope(path):
    """Loudness of the vocal band, one value per FRAME."""
    pcm = subprocess.run(
        ['ffmpeg', '-v', 'error', '-i', path, '-af', 'highpass=f=300,lowpass=f=3400',
         '-ac', '1', '-ar', str(SR), '-f', 's16le', '-'],
        capture_output=True, timeout=300, check=True).stdout
    samples = np.frombuffer(pcm, dtype='<i2').astype(np.float64)
    block = int(SR * FRAME)
    frames = len(samples) // block
    if frames < 50:
        raise ValueError('the audio is too short or did not decode')
    return np.sqrt(np.mean(samples[:frames * block].reshape(frames, block) ** 2, axis=1))


def onsets(env):
    return np.concatenate(([0.0], np.maximum(0.0, np.diff(env))))


def z(xs):
    sd = xs.std()
    return (xs - xs.mean()) / (sd if sd else 1.0)


def correlate(sig, ref, centre, span):
    """Best lag of `sig` against `ref`, searching centre ± span frames.

    Returns (lag, sigma, score): sigma is how many standard deviations the best
    score stands above the scores of every lag tried, so it depends on the
    span; score is the correlation itself, comparable across spans.
    """
    n, m = len(sig), len(ref)
    lags = np.arange(centre - span, centre + span + 1)
    scores = np.empty(len(lags))
    for k, lag in enumerate(lags):
        lo, hi = max(0, -lag), min(m, n - lag)
        scores[k] = (sig[lo + lag:hi + lag] @ ref[lo:hi]) / (hi - lo) if hi > lo else 0.0
    best = int(np.argmax(scores))
    sd = scores.std() or 1e-9
    return int(lags[best]), float((scores[best] - scores.mean()) / sd), float(scores[best])


def curves(notes, frames, shift=0.0):
    """The chart as two curves: 1 while a note sounds, and 1 where one starts."""
    mask, pulse = np.zeros(frames), np.zeros(frames)
    for start, end in notes:
        a = int((start + shift) / FRAME)
        b = min(int((end + shift) / FRAME), frames - 1)
        if 0 <= a < frames:
            pulse[a] = 1.0
            mask[a:b + 1] = 1.0
    return mask, pulse


def best_of(env_z, onset_z, mask_z, pulse_z, span, centre=0):
    """Loudness against held notes, or onsets against note starts: whichever
    locks on more convincingly."""
    by_energy = correlate(env_z, mask_z, centre, span)
    by_onset = correlate(onset_z, pulse_z, centre, span)
    return by_onset if by_onset[1] >= by_energy[1] else by_energy


def measure(env, notes, shift=0.0):
    """The chart's error against a vocal envelope. Positive: the singing comes
    later than the chart, so #GAP should grow by that much.

    Two searches. NEAR (±2 s) is the measurement: its sigma is what the
    thresholds were set against, and it is the only one a fix can come from.
    FAR (±15 s) only looks for a whole-intro mismatch, and its answer is never
    more than a suggestion, because songs repeat: a chorus later can line up
    with the chart nearly as well as the right one. On the test set a ±15 s
    search put "Too Good At Goodbyes" at +10.3 s, confidently, every window
    agreeing — and it is right to within 0.16 s.
    """
    frames = len(env)
    mask, pulse = curves(notes, frames, shift)
    if mask.sum() < frames * 0.03:
        raise ValueError('the chart covers almost none of the audio')
    env_z, onset_z, mask_z, pulse_z = z(env), z(onsets(env)), z(mask), z(pulse)
    wspan = int(WINDOW_SEARCH / FRAME)
    centre = 0
    lag, sigma, score = best_of(env_z, onset_z, mask_z, pulse_z, wspan)
    windows = window_lags(env_z, mask, lag)

    # A second look. The whole-song search stops at ±2 s, so an error just
    # past that ("Ignorance": 2.2 s) comes back as some weaker lag inside it
    # (0.88 s) — while the windows, which search ±2 s around that, all land
    # on the real one. When enough of them agree, search again around them.
    lags = sorted(w for _, w in windows)
    if len(lags) >= FIX_WINDOWS and lags[-1] - lags[0] <= DRIFT:
        median = lags[len(lags) // 2]
        if abs(median - lag * FRAME) > FIX_AGREE:
            centre = int(round(median / FRAME))
            lag, sigma, score = best_of(env_z, onset_z, mask_z, pulse_z, wspan, centre)
            windows = window_lags(env_z, mask, lag)

    result = {'lag': round(lag * FRAME, 3), 'sigma': round(sigma, 2), 'windows': windows,
              'far': None}
    if centre:
        result['recentred'] = round(centre * FRAME, 3)
    far_lag, _, far_score = best_of(env_z, onset_z, mask_z, pulse_z, int(SEARCH / FRAME))
    if (abs(far_lag - lag) * FRAME > WINDOW_SEARCH and far_score > score * FAR_BETTER
            and abs(far_lag) * FRAME < SEARCH - EDGE):
        result['far'] = round(far_lag * FRAME, 2)
        # Whether the windows, searched around the far lag, agree on it. A
        # repeat can fool this too — the chorus trap above — so all it can
        # earn is a suggestion, but a useful one: "Pressure" is 3.9 s late,
        # and around the near lag its windows look like drift.
        far_windows = window_lags(env_z, mask, far_lag)
        fars = sorted(w for _, w in far_windows)
        if len(fars) >= FIX_WINDOWS and fars[-1] - fars[0] <= DRIFT:
            result['farWindows'] = far_windows
    # A best lag at the very end of the range is not a peak, just the slope of
    # one outside it.
    result['edge'] = abs(lag - centre) * FRAME >= WINDOW_SEARCH - EDGE
    return result


def window_lags(env_z, mask, lag):
    """The lag in each 30 s window the chart sings in, searched ±2 s around
    `lag` (frames), as (window start, lag) in seconds; only confident ones."""
    frames = len(env_z)
    w, wspan, windows = int(WINDOW / FRAME), int(WINDOW_SEARCH / FRAME), []
    for start in range(0, max(1, frames - w), w):
        sub = mask[start:start + w]
        if sub.sum() < w * 0.10:
            continue
        lo = max(0, start + lag - wspan)
        seg = env_z[lo:start + lag + w + wspan]
        if len(seg) < w:
            continue
        found, s2, _ = correlate(seg, z(sub), start - lo + lag, wspan)
        if s2 >= MIN_SIGMA:
            windows.append((round(start * FRAME, 1), round((found - (start - lo)) * FRAME, 3)))
    return windows


def verdict(result):
    """What to do about a measurement, as (verdict, shift in seconds).

      fix      confident (sigma >= 5), at least 3 windows that all agree within
               0.1 s, and their median is 80 ms or more: the one case written
               into #GAP without a person. The shift is the windows' median,
               not the whole-song lag, which the onset curve can pull a few
               frames off.
      ok       confident, and the error is under 80 ms: leave it
      drift    the windows disagree by more than 0.3 s: a BPM error or a
               different edit, which no GAP can fix
      suggest  a plausible lag (or a far one, see measure), for a person to
               try with one press; also what windows agree on when the
               whole-song search could not reach it
      unsure   nothing to go on
    """
    lag, sigma, windows, far = result['lag'], result['sigma'], result['windows'], result['far']
    lags = sorted(w for _, w in windows)
    median = lags[len(lags) // 2] if lags else lag
    fars = sorted(w for _, w in result.get('farWindows') or [])
    if len(lags) >= 2 and lags[-1] - lags[0] > DRIFT:
        # Drift around the near lag, agreement around the far one: the chart
        # is simply further off than the near search reaches.
        return ('suggest', fars[len(fars) // 2]) if fars else ('drift', lag)
    if result['edge'] and far is None:
        return 'unsure', lag
    if (not result['edge'] and sigma >= FIX_SIGMA and len(lags) >= FIX_WINDOWS and far is None
            and all(abs(w - median) <= FIX_AGREE and abs(w - lag) <= FIX_AGREE for w in lags)):
        if abs(median) < NEGLIGIBLE:
            return 'ok', 0.0
        # Found only on the second look: a person presses it.
        return ('suggest' if result.get('recentred') else 'fix'), median
    if far is not None:
        return 'suggest', far
    if sigma >= SUGGEST_SIGMA:
        return ('ok', 0.0) if abs(lag) < NEGLIGIBLE else ('suggest', lag)
    return 'unsure', lag


def check(vocals_path, chart_path):
    result = measure(envelope(vocals_path), chart_notes(chart_path))
    result['verdict'], result['shift'] = verdict(result)
    result['shift'] = round(result['shift'], 3)
    return result


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__.strip().splitlines()[-1].strip())
    print(json.dumps(check(sys.argv[1], sys.argv[2]), indent=1))
