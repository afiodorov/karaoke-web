# Handoff

Browser karaoke for an UltraStar song library. Built so a few people in
different households can sing without installing anything or hunting for
songs.

## Where things are

| path | what |
|---|---|
| `src/game.ts` | the engine: clock, media, seeking, tuning, all drawing |
| `src/scorer.ts` | one singer's scoring; `Game` holds one `Scorer` per player |
| `src/parser.ts` | `.txt` chart → `Chart`; the one place GAP and BPM become seconds |
| `src/mic.ts` | getUserMedia + AudioWorklet plumbing |
| `src/mix.ts` | plays the recording and its instrumental sample-locked through Web Audio, so the vocals step 100% / 30% / off instantly. Every song with an instrumental is sung on it; `<audio>` is the fallback. Implements `Playback` |
| `src/pitch-processor.ts` | CAMDF pitch detection, runs in the worklet |
| `src/take.ts` | the take: each microphone placed on the song's timeline, and the WAVs the result screen offers (voice alone, voice + instrumental). Memory only, dropped when the next song starts |
| `src/main.ts` | screens, settings, key bindings, song startup, the song list and its previews |
| `scripts/scan_songs.py` | library → `public/songs.json` (generated; gitignored) |
| `scripts/check_timing.py` | finds mistimed charts across the whole library |
| `scripts/fix_gap.py` | rewrites a chart's `#GAP` line, byte for byte |
| `scripts/make_instrumentals.py` | Demucs → `<song> [INSTR].mp3` beside each song, for the M key. Adds files only |
| `scripts/vocal_signal.py` | mid-minus-side vocal isolator used by the checker |
| `scripts/deploy.sh` | build + rsync to the server. Run 2026-12-07. |
| `scripts/gapd.py` | the admin's gap corrections, written into the chart on the box |
| `scripts/songd.py` | the admin's song downloads: a queue, one worker, five steps; see "Adding songs" |
| `scripts/usdb.py` | USDB Syncer as a library: search, and download one song headless |
| `scripts/timing.py` | the chart against Demucs's vocals stem; decides fix / suggest / drift / unsure |
| `src/library.ts` | the Add songs dialog |
| `deploy/songd/`, `deploy/songd.yml` | songd's image and compose service |
| `deploy/` | the box's side: Caddy site block, the Google oauth2-proxy, gapd, the email allowlist |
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
- **Every printable key on the song list types into the search box.** Which is
  why `s` and `f` are Shift+S and Shift+F *there*, and why the queue key is
  Shift+Enter rather than Q or +: a printable key cannot be a shortcut on that
  screen any more. On the sing screen nothing changed. This is the other half
  of the bargain commit 2016f1e struck — it stopped the shortcuts eating what
  was typed *into* the box; this hands them the keystrokes that arrive before
  the box has focus.
- **`update()` may not touch the DOM; `draw()` may not keep state that matters.**
  The level meters, the "not hearing you" timer and the toasts all respect
  this: `lastHeard` is written in `update()` from numbers only, and the toast
  is a string and a wall-clock stamp that `draw()` is free to expire. Reading
  `PitchSource.volume` in `update()` is fine; drawing it is `draw()`'s job.
- **The queue is in memory only, and that is deliberate.** Three browsers share
  nothing, so a persisted queue would reappear on a different evening with
  nobody in the room who agreed to it. Bests *are* persisted, per browser, and
  validated on read — a half-written store must not take the song list down.
- **A singer with no microphone is never scored or rated.** `scorer.mic ===
  null` covers both practice mode and a microphone that failed to open, and the
  canvas draws `–` and "not scoring" for them instead of a number and a
  rating. `showResult` has to read who was heard *before* `stopMics()` clears
  `micAttempts`, or every column looks unheard.
- **One staff per singer, and the score lives on it.** `staffRects` lays them
  out; a solo singer keeps the historical rect and the big corner score, and
  tests pin both. This supersedes the earlier "every score stays exactly where
  it was, with the name beside it" layout: that existed because two voices
  shared one staff, where a number in the corner could not say whose it was. It
  also retires the trail's lane-splitting — each trail has its own staff now,
  so it gets the full height of the note bar — and puts each singer's live note
  tab on their own staff's right edge, which is what the two of them used to
  overlap on.
- **`chart.duration` is the end of the last note, not the length of the
  track.** The parser sets it from the last line (`parser.ts`), and
  `scan_songs.py` writes the same number into the manifest. Ending the song
  there cut the outro off every song in the library — the loop stopped 1.5 s
  after the final syllable. `Game.songEnd()` is the answer to "when does this
  song end": `#END` if the chart sets one, else `audio.duration`, else the old
  last-note rule as a backstop for a length that is not known yet. Seeking and
  the progress bar use it too. Tests pin all three branches.
- **"Stopped early" is about unsung lines, not about how the song ended.**
  `Game.pastLastLine()` is the test, and it allows for the microphone delay,
  because the scoring runs on after the music. Esc during the outro is somebody
  finishing a song, not quitting one.
- **The preview and the song must never play at once.** The song list plays
  the preselected song behind itself, on its own `#preview-audio` and
  `#preview-video`. `stopPreview()` is called from `showScreen` (anything but
  the list), from the top of `startSong` — before any microphone opens, or the
  preview is heard, scored and echo-cancelled against — and from
  `openSettings`. It also has to `load()` after clearing `src`, or the video of
  a song nobody chose downloads all evening.
- **`select()` focuses the card it marks, and the card's `focus` listener calls
  `select()`.** That is deliberate — tabbing preselects too, so there is never
  a second, invisible cursor — and it terminates only because the second call
  sees the id it already has. Keep that early exit.
- **A card's `focus` listener ignores mouse focus**, via `:focus-visible`.
  Clicking focuses before it clicks, so without that test the click handler
  would always find the card already preselected and sing it on the first
  click, which is exactly what "one click selects, a second sings" is not.
- **`[INSTR]` files are never the song.** `"Song [INSTR].mp3"` sorts before
  `"Song.mp3"`, so a chart with no `#MP3` header would pick the instrumental
  by the alphabetical fallback. Both `scan_songs.py` and
  `make_instrumentals.py` exclude it. And M holds the game's clock
  (`Game.holdClock`) while the new file loads: the element reads 0 until it
  has been seeked, and scored against that would be a jump to the top.
- **The take is placed by song time, with one anchor per stretch of playback.**
  The worklet posts raw input in 4096-sample chunks stamped with its own
  context time; `Take.push` turns that into song time (less `micDelay`, the
  scorer's number) and keeps the offset fixed until a chunk's estimate is
  more than `REANCHOR` (0.1 s) out — a seek. Placing each chunk by its own
  estimate jitters by milliseconds and clicks between chunks. A rewind sings
  over the line again, a pause records nothing, and nothing is recorded while
  a track swap is in flight (the element reads 0 until seeked).
- **The take is placed by the mic delay, which is kept per output device**
  (`src/calibration.ts`, keyed by Chrome's "Default - AirPods Pro" label).
  Over AirPods a singer is ~0.25 s behind the game; laptop speakers, a few
  ms. The take is placed by the mic delay *less* `PITCH_LAG_SAMPLES` (3584,
  ~75 ms at 48 kHz): the scorer sees a note's pitch that late, because the
  worklet's volume gate reads the oldest quarter of its window — measured by
  running the worklet on a tone, 67–74 ms. So one slider value is right for
  both the scorer and the download.
- **Do not learn the delay from the singing.** It was built and shipped:
  line the take up with the original vocals (recording minus instrumental)
  by syllable onsets, shift the download, and learn the delay per device.
  It passed on Juanes and on a fake mic playing the real vocals, and failed
  on a person singing "Happy New Year": steady songs put a syllable every
  0.3 s, and onsets *and* pitch classes matched one syllable off nearly as
  well as in time, so it shifted the take a syllable early. A delay set by
  ear (240 ms on AirPods) gave a download that was right.
- **"Measure it" plays clicks and listens for them** (`src/clicks.ts`,
  `measureDelay` in main.ts). Seven 15 ms noise bursts, uneven and ≥ 0.9 s
  apart (longer than the 0.8 s searched, so one is never taken for the
  next), played through a 'playback' AudioContext like the mixer's and
  recorded by a `Mic` into a `Take` with no delay — the song's own path. The
  echo canceller is off for it, or it would cancel the clicks. All but one
  must be heard at 20 dB over the room and agree within 20 ms. Headphones:
  hold one against the microphone. Tested on this box through PulseAudio —
  Chrome hides monitor sources, so a `module-remap-source` of the null
  sink's monitor is the mic: clicks came back identically within each run,
  and an added 200 ms `module-loopback` measured ~200 ms more. The null
  sink's own delay changes between runs (104 / 148 ms); real hardware's
  does not.
- **↑ ↓ are the vocals in 5% steps; Shift+↑ ↓ the music.** M goes off → 30%
  → 100% → off, and any in-between level counts as the 30% stop, so M from
  10% goes to 100%. The same on every song: one without an instrumental
  answers ↑ ↓ with a toast, never by moving the music instead.
- **The rating is relative.** Points earned over points on offer *so far*, so a
  flawless half-song is not "Tone Deaf". At the end it equals the absolute
  rating, and a test pins that.
- **Echo cancellation is chosen when the stream opens.** It cannot be changed
  on a running track, so the checkbox has to reopen every microphone
  (`reopenMics`) the way the device pickers do, or it silently does nothing
  until the next song — which is exactly how it behaved for months.
- **Asking for it is not getting it.** A device or driver can refuse the
  constraint and `getUserMedia` resolves anyway, unprocessed. Only
  `track.getSettings().echoCancellation` says what happened, and
  `getCapabilities()` whether it was ever possible; Settings shows both,
  because a ticked box over a microphone that never cancelled anything is
  worse than no box.
- **The leak is measured, not guessed from the device name.** `Game` averages
  each microphone through `instrumental()` windows — no line running, a second
  clear either side — and Settings, which pauses the song, samples the same
  microphone again for the room on its own. Louder with the music than without
  means the speakers; the same both ways means the room, and the noise gate is
  the answer instead. `setMic` resets the average, because a reopened stream is
  a different measurement. Note the consequence: the figure cannot move while
  Settings is open, since `update` does not run while paused.

- **`hidden` loses to any `display` in the stylesheet.** `.chip` is
  `display: inline-flex`, so a chip with the `hidden` attribute stayed on
  screen; the vocals toggle already had a one-class patch for this, and
  `.chip[hidden]` now covers the lot. Worth remembering for the next
  component that is hidden by attribute.
- **Octaves are free, musically.** The scorer folds the sung pitch into the
  target note's octave, so singing a line an octave down scores the same.
  That is what makes "any octave" in the voice filter honest rather than a
  fudge — and why those cards carry "an octave down": the song is reachable,
  but not as written. `src/range.ts` holds the arithmetic, away from the DOM
  so it can be tested; strain is the worse end, never the two ends summed.

- **The pitch worklet emits nothing.** `PitchProcessor.process` reads its
  input and never writes an output, so the zero gain hanging off it is not a
  mute you can turn up — open it to 1 and the speakers get silence. Foldback
  ("hear yourself") is therefore its own branch straight off the
  `MediaStreamAudioSourceNode`. Verified by instrumenting `AudioNode.connect`
  in the page: source → worklet → gain 0 → destination, and source → gain
  0.5 → destination, side by side.
- **A gain applies live; a constraint does not.** Foldback is a `GainNode`,
  so the slider reaches a song in progress with no reopening — checked by
  counting `getUserMedia` calls across a slider move (1 → 1). The echo
  canceller, two rows up in the same dialog, is a capture constraint and has
  to reopen the stream. Same dialog, opposite mechanics.

265 tests, run against the real library. `npm run check` is types + tests.

## Next: duet parts

The remaining half of two-player support. `parser.ts` reads the `P1`/`P2`
markers, sets `players`, and then drops every P2 note (`if (player !== 1)
continue`), so the one duet chart in the library is sung as its P1 part by both
singers. The screen is ready for it — there is a staff per singer, each drawing
the line it is handed — so the work is in the parser (a line list per player),
in `Game` (a prepared chart per scorer, and a lyric line per staff) and in
`scan_songs.py`, whose `players` field already says which charts want it.

## Two players: how it was built

The format work was nearly free; the engine work was a refactor.

**Already there.** The parser reads `P1`/`P2` markers and sets `players`, but
discards everything after `P1` (`parser.ts:61`). Exactly one chart in the
library is a duet (Luis Fonsi & Demi Lovato — Échame la culpa), so duet charts
are not the interesting case.

**The interesting case is two people on one track** — two singers together, or
against each other.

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

1. **Echo cancellation gets harder.** With two mics in one room each hears the
   other singer. `echoCancellation` is tuned for a speaker, not for a second
   voice. Expect crosstalk; the noise gate is still one slider for both, and
   per-player is the first thing to try.
2. ~~**The live note tab** is drawn at the same x for every singer, so with two
   of them the tabs overlap.~~ Fixed by giving each singer their own staff: the
   tab sits on the right edge of their own track.

**Two microphones at once works.** Chrome hands out concurrent `getUserMedia`
streams on different `deviceId`s, each with its own `AudioContext` — checked on
this machine with the Trust USB microphone and the built-in one, both live in
the same song. That was the open risk; it is closed.

### Two singers, as it works now

Everything lives in Settings: a **Second singer** checkbox, a microphone picker
and a **name** for each. Names default to "Singer 1" and "Singer 2", are capped
at 16 characters, and are saved per browser like every other setting.

- **The pickers warn** when both singers would end up on one physical
  microphone — same `deviceId`, or the same `groupId`, which is how Chrome's
  `default` pseudo-device gives itself away. Two people on one microphone
  cannot be told apart: both scores would follow whichever voice is louder.
- **Names show only when there are two singers**: above each singer's own
  staff, with a dot in their colour and their score and rating on the right of
  the same row, and on the result columns. A solo singer keeps the bare corner
  score, and still sees a name they have set on the result card.
- **The paused overlay names them too** — "Mum Trust GXT234 · Dad MacBook Air",
  each name in that singer's colour. "1:" and "2:" meant nothing to a person
  holding one of the microphones.

### Joining and leaving mid-song

Ticking or unticking the box during a song takes effect at once; it used to
wait for the next song. `Game.addSinger` and `Game.removeSinger` do the work,
and `main.ts`'s `applySingerCount` opens or stops the microphone to match.

- **A joiner is judged on the part they sang.** `Scorer.join` records the beat
  they arrived on, and `maxScoreSoFar` counts only note beats and lines from
  there, so somebody who walks in at the last chorus and sings it perfectly
  rates Ultrastar rather than Tone Deaf. Their *score* is still only what they
  earned, so they cannot win a song they sang a third of. The one line they
  joined part way through counts whole against them — a few points of rating,
  on one line.
- **A quitter is dropped.** Their scorer goes, so they are not on the staff and
  not on the result screen. The song always keeps at least one singer;
  `removeSinger` refuses the last one.
- Twelve tests in `tests/scoring.test.ts` ("joining and leaving …") cover this,
  including that joining disturbs nothing for the singer already there, and
  that a joiner who arrives during the intro is scored like everybody else.

## Deploying

**Run, as of 2026-12-07.** The app and 698 MB of audio and art are on the box
at `/srv/sing`; videos have not been sent yet (`--go --video` tops them up, and
rsync is incremental so it only moves the mp4s).

- `./scripts/deploy.sh` dry-runs by default; `--go` sends the app and the
  code of both services (gapd, songd). Defaults to `HOST=linuxbox`,
  `REMOTE=/srv/sing`.
- **The server owns the library** (since 2026-12-08, when songs started being
  added from the app). The app goes up without `songs.json`; the script then
  rescans the server's library into it, with `song-overrides.json` pushed
  alongside (empty now, but still honoured). Media is sent only with
  `--push-songs` (`--ignore-existing`, so it never replaces anything there);
  `--pull-songs` brings the server's new songs to this machine the same way.
- **The server owns the charts.** Corrections are made on the box, so `*.txt`
  is pushed with `--ignore-existing`: a new song gets its chart, an existing
  one is never overwritten. Without that every deploy would silently revert
  every correction. `--pull-charts` brings them home for UltraStar, backing the
  local charts up to `~/songs-chart-backups` first — the only thing in the
  script that writes to the library.
- **`/srv` is root-owned**, so the script's own `mkdir -p` cannot create
  `/srv/sing` — it was made once by hand with `sudo` and `chown` to the user
  the deploy runs as. A fresh server needs that again before the first run.
- The box is a small VPS that was already there. The whole library with video
  is a fraction of one per cent of its disk, and a family singing at weekends
  is nowhere near its traffic allowance, so hosting this costs nothing on top
  of a server that already existed.

### The server side

`deploy/` holds what goes on the box; `Caddyfile.example` is the older
standalone version, kept for a server that is not this one.

| file | where it goes |
|---|---|
| `deploy/Caddyfile.sing` | a site block in the box's `Caddyfile` |
| `deploy/oauth2-proxy-google.yml` | a service in the box's `docker-compose.yml` |
| `deploy/family-emails.txt.example` | `oauth2-proxy-google/family-emails.txt`, beside it |

The hostname in both is `SITE`, read from the environment with the example as
a fallback, so the repo never carries it. **Set `SITE` in the box's `.env`
before pasting either file**, or Caddy will answer on `sing.example.com` and
the OAuth redirect will name a host nobody owns. The real allowlist, which has
real email addresses in it, is gitignored — only the `.example` is here.

**Auth is Google, not a password.** A box that already runs an oauth2-proxy
for something else is likely gating on a provider the family has no accounts
for — ours gated on *GitHub* — so the karaoke site gets a second instance with
`--provider=google` and an email allowlist. Caddy then serves `/songs/*` from disk behind that
cookie — the browser attaches it to `<audio>`, `<video>` and `<img>` by itself,
and `file_server` does the Range requests that make seeking inside a 61 MB
video work. No application code is involved in authentication at all.

- **Never add `--email-domain` to the Google proxy.** `*` admits every Google
  account alive and `gmail.com` admits every Gmail account alive, and either
  would serve the whole library to them. `--authenticated-emails-file` meets
  oauth2-proxy's "one of email-domain / authenticated-emails-file /
  htpasswd-file" requirement on its own — verified against v7.15.4.
- oauth2-proxy **watches** the allowlist file, so adding a singer needs no
  restart.
- Automatic HTTPS, which the microphone **requires**: `getUserMedia` works only
  on HTTPS or localhost.
- Keep it out of search engines.
- **Three households, not one.** Each singer is a separate user with their own
  browser, so settings, the chosen microphone and the microphone delay all live
  in `localStorage` and each gets their own — which is right, since a phone on
  Bluetooth needs a very different `micDelay` from a laptop with a USB mic.
  Gap corrections used to be stuck there too; `gapd` is what gets them out.

### The admin, and gap corrections

`scripts/gapd.py` and `scripts/songd.py` are the only things in this project
that run code on the server. Everything else is Caddy serving files.

The tuning keys have always POSTed to `/__gap`. In dev that is Vite
middleware, which records the correction in `song-overrides.json` and answers
204. In production it is `gapd`, which rewrites the chart's `#GAP` line and
answers 200 — so a correction made while singing in the living room reaches the
chart, the other two households, and UltraStar on the desktop.

- **The admins are the lines of `admins.txt`**, beside `family-emails.txt`
  (with no such file, the allowlist's first line), read per request. Not marked
  in the allowlist itself: oauth2-proxy reads each of its lines whole as an
  address, so `x@y admin` locks x@y out. That keeps the addresses out of this
  repo, which is public, and out of the Caddyfile. Everyone signed in may reach
  `/__gap`; `gapd` answers 403 to everyone but an admin.
- It trusts `X-Auth-Request-User` only because Caddy overwrites whatever the
  client sent. Absent means the request did not come through Caddy, and is
  refused.
- **Every write is backed up first**, to `/srv/sing/chart-backups`, and the
  names carry microseconds: `[` and `]` POST on *every* keypress, so several
  writes a second are normal, and a second-resolution name had each backup
  clobber the one before it until the pristine chart was gone.
- The chart edit is `fix_gap.shift_bytes`, the same byte-exact function the CLI
  uses, followed by an atomic `os.replace`. One implementation, so the two
  cannot drift on the only line we are allowed to write.
- On a 200 the client **forgets its local copy** (`absorbWriteThrough`), and
  `gapd` clears the song's `gapOffset` from the served `songs.json`. Both are
  necessary: `gapOffsetFor` is `localStorage ?? song.gapOffset ?? 0`, so a
  correction living in the chart *and* still remembered would be applied twice.

### Adding songs: songd

`/__songd/*` goes to `songd`, a container built from `deploy/songd/Dockerfile`
(ffmpeg, Demucs on torch 2.0 CPU, USDB Syncer; ~3.7 GB) that runs the code
deploy.sh pushes to `/srv/sing/songd`. Same admin rule as gapd, same
`X-Auth-Request-User` trust, and POSTs must be JSON so another site cannot
drive the admin's session with a form.

- **One worker, jobs in sqlite** (`/srv/sing/songd-state/songd.db`). A job
  running when the container stops starts again on the next boot. Demucs takes
  every core it is given, so two at once would only make both slower.
- **The library is touched once per song**: the finished folder is copied in
  as `.songd-<job>` and renamed into place. The scanner skips dot folders. A
  folder of the same name (compared NFC and case-folded, because macOS writes
  NFD) means the job fails without changing anything.
- **songs.json gets one row**, via `scan_songs.upsert_entry`; every other row
  is left exactly as it was, so gapd's cleared `gapOffset`s stay cleared.
- **It runs as uid 1000**, the library's owner. (gapd runs as root, so a chart
  it rewrites becomes root's. Harmless so far, worth fixing the same way.)
- **USDB needs a login** for everything, even a song page: `USDB_USER` and
  `USDB_PASSWORD` in the `.env` beside the box's compose file. The download itself runs in a
  process of its own per job: the syncer keeps global state and posts Qt
  events (which want a `QCoreApplication`), and a process is what Cancel can
  kill. It calls the syncer's `_SongLoader._run_inner`, not `run`, because
  `run` logs a failure and returns as if it had worked.
- **YouTube refuses the box's IP** ("Sign in to confirm you're not a bot"),
  on every player client. `/srv/sing/songd-state/youtube-cookies.txt`, a
  Netscape cookies file from a private window signed in to a *spare* Google
  account, is fed to the syncer's own `DangerouslyUseYtCookies` and
  `GetYtCookies` hooks, so a download that meets the check is retried signed
  in. Expect to re-export it every few weeks or months.
- **Timing** (`timing.py`): numpy, so it searches ±15 s. The verdict comes only
  from the ±2 s search, where the sigma thresholds were set; a far match is a
  suggestion, never a fix (see the README for the chorus trap). A best lag at
  the very edge of a search range is treated as no answer. Validated on ten
  songs with planted errors of +0.8, −0.5 and −5 s: no wrong answer was ever
  "fix" or a confident suggestion. An automatic fix backs the USDB chart up to
  `chart-backups` first, like gapd.
- Image changes need `docker compose up -d --build songd` on the box; code
  changes need only a deploy and `docker compose restart songd`.

## Long term: get rid of the JSON

`song-overrides.json` is a stopgap, and is now empty. Its two corrections, made
by ear before gapd existed (Maluma – Hawái +2634 ms, Sam Smith – Too Good At
Goodbyes −170 ms), were written into the server's charts on 2026-12-08, with
backups in `chart-backups`. The timing check had measured the second at
−0.16 s on its own. **The Mac's copies of those two charts are still the old
ones** until `deploy.sh --go --pull-charts`.

`gapd` writes through to the chart in production, so every correction made
since goes straight into the file and never enters this JSON.

Then the long-term shape: the tuning keys write straight through to the chart
file in dev too, `song-overrides.json` disappears, and the chart is the single
source of truth for both this app and UltraStar. `public/songs.json` can stay —
it is a generated build artefact, not state.

## Long term: the box is temporary

It is expected to go away, so the library has to be movable without the family
noticing. Two separate indirections, and neither one needs the app rehosted:

- **`VITE_SONGS_BASE`** (`main.ts`) is where the library lives, relative by
  default so the app and the library share an origin and one cookie covers
  both. Point it at an absolute URL to move the library. Cross-origin,
  `<audio>`, `<video>` and `<img>` still load with no CORS headers, but the
  chart is read with `fetch()` and needs `Access-Control-Allow-Origin` — which
  `deploy/Caddyfile.sing` already sets, so the move does not touch it.
- **DNS** is where the *app* lives. The hostname must stay the same whatever
  serves it, because **`localStorage` is keyed to origin**:
  changing the hostname silently throws away everyone's microphone choice,
  their calibrated `micDelay` and every gap correction they ever made.

The likely home for the library is Cloudflare R2: the 7.3 GB fits its 10 GB
free tier and **egress is free**, which is the number that matters when a video
averages 61 MB — on S3 the same evening's singing is billed per gigabyte. Both
serve Range requests, so seeking survives the move. What R2 cannot do is
`basic_auth`; the equivalent of the Google gate there is Cloudflare Access with
Google as the IdP, free for up to 50 users, which keeps the cookie model
identical to the one on the box today.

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
