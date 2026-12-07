#!/usr/bin/env python3
"""Shift a chart's #GAP by a measured offset, editing only that one line.

The file is read and written as BYTES and only the GAP line is replaced, so
encoding, byte-order marks, line endings and every other character survive
untouched. Charts in this library have no second copy, so nothing here guesses.

  fix_gap.py --dry "Song Folder" +1990 ["Another" -350 ...]
  fix_gap.py --go  "Song Folder" +1990
"""
import os, re, sys

LIBRARY = os.path.expanduser('~/songs')
GAP = re.compile(rb'^(#GAP:)([^\r\n]*)$', re.IGNORECASE)


def chart_path(folder):
    full = os.path.join(LIBRARY, folder)
    txts = [f for f in os.listdir(full) if f.lower().endswith('.txt')]
    if not txts:
        raise ValueError(f'no .txt in {folder}')
    return os.path.join(full, sorted(txts)[0])


def shift_bytes(data, delta_ms):
    """Return (old_gap, new_gap, new_bytes) for a chart shifted by delta_ms.

    Pure: no file touched. Only the #GAP line is rebuilt, so encoding, byte
    order marks, line endings and every other character survive. Shared with
    gapd.py, which applies the same edit on the server — one implementation,
    so the two cannot drift apart on the one line we are allowed to write.
    """
    lines = data.split(b'\n')
    for i, line in enumerate(lines):
        stripped = line.rstrip(b'\r')
        m = GAP.match(stripped)
        if not m:
            continue
        raw = m.group(2).strip()
        # UltraStar accepts both ',' and '.' as the decimal mark; keep whichever.
        comma = b',' in raw
        old = float(raw.replace(b',', b'.'))
        new = old + delta_ms
        text = (f'{new:.0f}' if float(new).is_integer() and b'.' not in raw and not comma
                else f'{new:.2f}'.rstrip('0').rstrip('.'))
        out = text.replace('.', ',').encode() if comma else text.encode()
        rebuilt = m.group(1) + out
        if line.endswith(b'\r'):
            rebuilt += b'\r'
        lines[i] = rebuilt
        return old, new, b'\n'.join(lines)
    raise ValueError('no #GAP line')


def shift(path, delta_ms, write):
    with open(path, 'rb') as fh:
        data = fh.read()
    try:
        old, new, rebuilt = shift_bytes(data, delta_ms)
    except ValueError:
        raise ValueError(f'no #GAP line in {os.path.basename(path)}') from None
    if write:
        tmp = path + '.tmp'
        with open(tmp, 'wb') as fh:
            fh.write(rebuilt)
        os.replace(tmp, path)          # atomic: no half-written chart
    return old, new


def main(argv):
    if not argv or argv[0] not in ('--dry', '--go'):
        print(__doc__)
        return 1
    write = argv[0] == '--go'
    rest = argv[1:]
    pairs = [(rest[i], float(rest[i + 1])) for i in range(0, len(rest) - 1, 2)]
    for folder, delta in pairs:
        try:
            path = chart_path(folder)
            old, new = shift(path, delta, write)
        except Exception as exc:                      # noqa: BLE001
            print(f'  SKIP {folder}: {exc}')
            continue
        verb = 'set' if write else 'would set'
        print(f'  {verb} GAP {old:>8.0f} -> {new:>8.0f} ms  ({delta:+.0f})  {folder}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
