# Handoff

Browser karaoke for an UltraStar song library. Built so two parents — and a
girlfriend in another household — can sing without installing anything or
hunting for songs.

## Where things are

| path | what |
|---|---|
| `src/game.ts` | the engine: clock, scoring, seeking, tuning, all drawing |
| `src/parser.ts` | `.txt` chart → `Chart`; the one place GAP and BPM become seconds |
| `src/mic.ts` | getUserMedia + AudioWorklet plumbing |
| `src/pitch-processor.ts` | CAMDF pitch detection, runs in the worklet |
| `src/main.ts` | screens, settings, key bindings, song startup |
| `scripts/scan_songs.py` | library → `public/songs.json` (generated; gitignored) |
| `scripts/check_timing.py` | finds mistimed charts across the whole library |
| `scripts/fix_gap.py` | rewrites a chart's `#GAP` line, byte for byte |
| `scripts/vocal_signal.py` | mid-minus-side vocal isolator used by the checker |
| `scripts/deploy.sh` | build + rsync to the server. **Never yet run.** |
| `CHART-TIMING.md` | which charts were mistimed, what was changed, and why |

`~/songs` is the library and has **no backup**. Charts are backed up at
`~/songs-chart-backups/`. A `fix_songs.py` sitting in that folder has a branch
that deletes audio for cover-art MP3s — do not run it. Only ever write to the
`#GAP` line, via `fix_gap.py`, and back up first.

## Hard-won things that are easy to break

- **`#BPM` is multiplied by 4** at load (`USong.pas:1190`). `t = GAP/1000 +
  beat x 60/(BPM x 4)`.
- **Two clocks.** Scoring uses a detection beat offset by `-0.5`
  (`UBeatTimer.pas:294`); the lyrics do not. Exported as
  `DETECTION_BEAT_OFFSET`, and the synthetic singer in the tests must use it or
  the tests lie.
- **Never `trimEnd` a chart line.** A trailing space on a syllable is the word
  separator; trimming runs words together.
- **A line must not take over the staff while the previous one is still being
  sung.** In a busy song lines are 60 ms apart, so a flat 2 s run-up starts
  mid-line and the singer's own trace vanishes. See `lineDisplayTime`.
- **Canvas backing store follows both dimensions.** Checking width alone looks
  fine until full screen, which changes only the height.
- **Chrome ignores the system default microphone.** Only
  `deviceId: {exact: 'default'}` overrides its remembered per-site choice;
  `ideal` loses. Browsers without that pseudo-device reject `exact`, hence the
  fallback in `Mic.systemDefault`.
- **The rating is relative.** Points earned over points on offer *so far*, so a
  flawless half-song is not "Tone Deaf". At the end it equals the absolute
  rating, and a test pins that.

213 tests, run against the real library. `npm run check` is types + tests.

## Next: two players

The format work is nearly free; the engine work is a refactor.

**Already there.** The parser reads `P1`/`P2` markers and sets `players`, but
discards everything after `P1` (`parser.ts:61`). Exactly one chart in the
library is a duet (Luis Fonsi & Demi Lovato — Échame la culpa), so duet charts
are not the interesting case.

**The interesting case is two people on one track** — parents singing together,
or against each other. That needs:

1. **Extract a `Scorer` from `Game`.** Today `Game` owns one set of
   `score`, `scoreGolden`, `scoreLine`, `snapshots`, `noteCursor`, `lastBeat`,
   `nextLineToSettle`, `trail` and `trace`, and also owns the clock, the media
   and the drawing. Pull the per-singer state into a class the `Game` holds an
   array of. Do this first; everything else is easy afterwards and horrible
   before. Seeking and `retune` must fan out to every scorer — `seek` already
   restores snapshots, so it needs to do that per player.
2. **A `Mic` per player**, each pinned to its own `deviceId`. `Mic` is already
   per-instance, so this is mostly settings and UI: the picker is single-select
   and `settings.deviceId` is a single string. Two cheap USB mics on one laptop
   usually enumerate fine; check `groupId` to stop both players being assigned
   the same physical device.
3. **Echo cancellation gets harder.** With two mics in one room each hears the
   other singer. `echoCancellation` is tuned for a speaker, not for a second
   voice. Expect crosstalk and consider the noise gate per player.
4. **Drawing.** Two staves stacked, or one staff with two traces in different
   colours. Two score readouts, two pitch markers. The result screen becomes
   two columns with a winner.
5. **Rating per player** — `pace` is already per-scorer once step 1 is done.

A sensible first milestone: two scorers on one shared staff, two colours, one
mic each, no layout changes. That proves the refactor without touching design.

## Then: deploying

Not yet run, and it needs a decision or two.

- `./scripts/deploy.sh` dry-runs by default; `--go` sends audio and art
  (~700 MB), `--go --video` sends videos too (~7.3 GB). Defaults to
  `HOST=linuxbox`, `REMOTE=/srv/sing`.
- `Caddyfile.example` is the server side: automatic HTTPS (the microphone
  **requires** it), basic auth, long cache on `/songs/*`. Make the hash with
  `caddy hash-password`.
- Keep it out of search engines.
- **Three households, not one.** Parents and girlfriend are separate users with
  separate browsers. Settings, gap corrections and the chosen microphone all
  live in `localStorage`, so each gets their own — which is right for
  microphone and delay, but means a gap fix made by one does not reach the
  others. That is the argument for the next item.

## Long term: get rid of the JSON

`song-overrides.json` is a stopgap. It currently holds two corrections made by
ear:

```json
{ "Maluma - Hawái": 2634, "Sam Smith - Too Good At Goodbyes": -170 }
```

These are applied on top of the chart at load, which means **UltraStar on the
desktop still plays those two out of time**. The fix is to write them into the
charts and drop the entry:

```sh
python3 scripts/fix_gap.py --go "Maluma - Hawái" 2634
python3 scripts/fix_gap.py --go "Sam Smith - Too Good At Goodbyes" -170
```

Then the long-term shape: the tuning keys write straight through to the chart
file in dev, `song-overrides.json` disappears, and the chart is the single
source of truth for both this app and UltraStar. `public/songs.json` can stay —
it is a generated build artefact, not state.

## Known loose ends

- **Alicia Keys — Fallin'** is mistimed but not fixable with a gap: +1.55 s in
  the first half, +0.90 s in the second. Different edit of the song. Needs an
  ear.
- **63 of 137 charts are inconclusive** to the timing checker — ballads and
  unplugged tracks lack the onset structure. The mid-side signal arrived after
  that sweep and might rescue some; the library has not been re-scanned with
  all three signals.
- Deferred and listed in the README: the `/songs/` dev-middleware findings
  (symlink escape, stream destroy on abort, `decodeURIComponent` 500,
  `SONGS_DIR` not resolved), empty `#END:` divergence, localStorage settings
  validation, rap notes, and extracting CAMDF into a pure testable function.
