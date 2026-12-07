# Handoff

Browser karaoke for an UltraStar song library. Built so two parents — and a
girlfriend in another household — can sing without installing anything or
hunting for songs.

## Where things are

| path | what |
|---|---|
| `src/game.ts` | the engine: clock, media, seeking, tuning, all drawing |
| `src/scorer.ts` | one singer's scoring; `Game` holds one `Scorer` per player |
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

227 tests, run against the real library. `npm run check` is types + tests.

## Next: two players

The format work is nearly free; the engine work is a refactor.

**Already there.** The parser reads `P1`/`P2` markers and sets `players`, but
discards everything after `P1` (`parser.ts:61`). Exactly one chart in the
library is a duet (Luis Fonsi & Demi Lovato — Échame la culpa), so duet charts
are not the interesting case.

**The interesting case is two people on one track** — parents singing together,
or against each other.

**Step 1, the `Scorer` extraction, is done.** `src/scorer.ts` owns everything
personal to a voice: `score`, `scoreGolden`, `scoreLine`, `snapshots`,
`noteCursor`, `lastBeat`, `nextLineToSettle`, `trail`, `trace`, and the pace and
rating that follow from them. `Game` owns the song and the screen, takes
`mics: (PitchSource | null)[]`, and holds one `Scorer` per entry. The things
that must reach every singer do:

- `update`, `seek` (so `skipGap`, `rewind`, `jump`), `retune` and
  `settleRemainingLines` all fan out, each scorer restoring its own snapshots.
- `onFinish` hands back a `SongResult[]`; `results()` is the list,
  `singers` the scorers. `total`, `pace`, `result()` and `setMic(mic)` still
  answer for player 1, so the single-player callers are unchanged.
- The notes are flattened once, into a `PreparedChart` the scorers share, so a
  second singer costs no extra copy of the chart.

Four tests in `tests/scoring.test.ts` ("two singers in …") hold the fan-out
down: break any one of `update`, `seek` or `retune` to only touch `scorers[0]`
and they fail. `harnessFor(chart, [singer, singer])` is how to add more.

What is left:

1. **A `Mic` per player**, each pinned to its own `deviceId`. `Mic` is already
   per-instance and `Game` already takes a list, so this is settings and UI
   only: the picker is single-select and `settings.deviceId` is a single
   string. Two cheap USB mics on one laptop usually enumerate fine; check
   `groupId` to stop both players being assigned the same physical device.
   `main.ts` still passes `mics: [mic]`, so nothing on screen has changed yet.
2. **Echo cancellation gets harder.** With two mics in one room each hears the
   other singer. `echoCancellation` is tuned for a speaker, not for a second
   voice. Expect crosstalk and consider the noise gate per player.
3. **Drawing.** The shared staff already draws every scorer: a colour per
   player (player 1 keeps the old palette, so one singer looks exactly as
   before), the hit/miss trail split into a lane per singer, and one score
   readout per singer stacked down the right. Still to decide: the live
   note tab on the right edge is drawn at the same x for everyone, so two of
   them overlap; and the result screen is still one column, with no winner.
4. **Rating per player** is done — `pace` and `ratingSoFar` are per scorer.

So the first milestone is now one step away: give the settings a second device
and pass two mics.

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
