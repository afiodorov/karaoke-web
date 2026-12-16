# Sing — a browser karaoke player for an UltraStar song library

Plays the UltraStar `.txt` charts in `~/songs` in a browser, listens through the
microphone, and scores the singing the way UltraStar Deluxe does.

**Bring your own songs.** There is no music, artwork or chart in this
repository and there never will be: it is a player, and it reads a library you
already have. Without one `npm run dev` says so and stops. No install for
whoever is singing: they open a URL.

**Or sing from a folder on your own computer.** Whoever is not signed in to
a hosted library gets the choice on the first screen: **Sign in with Google**,
or **Use songs on this computer**. The second takes a folder of UltraStar
songs — each song a folder with its `.txt` chart and its audio, nested as
deep as you like — reads the charts in the browser and plays every file
straight off the disk. No file is uploaded, and the site serves such a
visitor the app and a room for their phones (below) and nothing else. Chrome and Edge remember the folder for
next time; Firefox and Safari ask for it again; a phone cannot pick a folder
at all. The header then says **Songs: *the folder***, which is also the way
back to the choice. Add `?local` to the address to get the choice while
signed in, or press **Sign out** at the bottom of Settings: that signs this
browser out of the site, not out of Google. Phones queue from the QR code here too: for that the names of the
folder's songs — artist, title, language, year, length — are sent to the room
server, which keeps them in memory for as long as the room lasts, and nothing
else is. What a folder of your own does not have is the rest of what the
server does: **Add songs**, and making instrumentals — though a
`Song [INSTR].mp3` already beside a song is used. Videos a browser
cannot play (`.avi`, `.flv`) are left out and the song shows its picture.
The code is `src/local.ts`; its scan is `scripts/scan_songs.py` again, and
`tests/local.test.ts` holds the two to the same answer on every song in the
library.

Nothing here ever writes to the song library. It is read only. The one
exception is opt-in and only adds files: `scripts/make_instrumentals.py` (see
**Singing without the vocals**).

## Run it

    npm install
    npm run dev          # http://localhost:8765
    SONGS=/other/path npm run dev

`localhost` counts as a secure context, so the microphone works without
certificates. Anywhere else needs HTTPS.

| command | what it does |
|---|---|
| `npm run dev` | rebuild the manifest, start Vite |
| `npm run build` | manifest + `tsc --noEmit` + bundle into `dist/` |
| `npm run preview` | serve the built `dist/`, songs included |
| `npm test` | Vitest: parser, scoring, and every chart in the library |
| `npm run check` | types only |
| `npm run songs` | regenerate `public/songs.json` after adding songs |

Vite serves the song library at `/songs/` through a plugin in `vite.config.ts`,
with HTTP Range support — without 206 replies, media cannot seek.

## Tests

`tests/scoring.test.ts` drives the real `Game` with a fake microphone: a perfect
singer must score exactly 10000, silence exactly 0, and each difficulty must
accept or reject the right pitch error. It needs no browser because
**`Game.update()` touches no DOM** — only `draw()` does. Keep that seam intact.

`tests/library.test.ts` parses every chart in `~/songs` and asserts the engine
could play it. It skips itself when there is no library.

## Picking a song

Search by artist, title or language, or tap **Language**, last in the row
above the list, for the **language chips** — English, Spanish, Portuguese and whatever else the library holds, with
the number of songs in each. Several can be on at once, which is what a room
that sings in two languages wants; **All** clears them. A song tagged
`Spanish, English` appears under both, and `Russian (romanized)` sits under
plain Russian. Folded away again (a tap anywhere else, or **All**), the chip
says what is chosen: "Spanish", "Spanish +1".

**Order.** **A–Z** lists by artist and title, and pressed again turns it Z–A; **Shuffle** mixes the list up,
and pressed again deals a new mix (the mix holds while you search and filter).
**By artist** puts each artist with two or more songs under a heading,
"feat." partners folded in, and the artists with one song each together at
the end; tap a heading for only that artist. The cards are the same cards, so
a tap still previews. All three are remembered. The phone page (scan the
QR code) has the same three, and the same folded **Language** chip.

**Songs you can actually sing.** Beside the chips, **Voice** takes the lowest
and highest note you are happy with and hides everything that does not fit.
Either end can stay on *Any*. Two more controls appear once it is set: how
much to let through at each end — exactly, ±1, ±2 or ±4 semitones — and **any
octave**, which also keeps the songs that fit once you sing them an octave up
or down. That is not a cheat: the scorer compares pitch *classes*, so a line
sung an octave below the record scores exactly the same, and those cards say
**an octave down** so you know before you start.

The quick way in is the **&asymp;** button on the preview bar, or **Shift+R**:
it takes the range of the song you have landed on and shows everything that
fits inside it. Sing one song well, press it, and the list becomes the songs
in your range. It is a toggle — the button lights up, and pressing it again
on the same song puts the whole library back, as does **clear**.

Then let the arrow keys do the choosing:

| key | what it does |
|---|---|
| &larr; &uarr; &rarr; &darr; | move along the covers. Whatever you land on starts playing quietly behind the list — the track from where the singing starts, with its music video if it has one |
| Enter | sing the song you have landed on |
| Shift+M | the **no-vocals** button: hear the preview without the vocals, and sing it that way |
| Shift+R | the **&asymp;** button: show the songs that fit inside this one's range, and again to come back |
| Home / End | the first or last song in the list |
| Esc | put the preview away |
| Backspace | while a preview plays: stop it, keeping the song preselected so the arrows carry on from it (works in full screen, where Esc does not); otherwise go to the search box and take a letter off |
| &darr; / Enter | from the search box, straight into the list |

The mouse works the same way: **one click preselects** a song and starts it
playing, **a second click sings it**. One click on a song that is already
preselected sings it straight away.

**Just start typing** to search: every printable key goes to the search box, so
a name can be typed from the grid without reaching for the mouse, and `/`
focuses the box without typing anything. That costs the two single-letter
shortcuts on this screen only — **Shift+S** opens Settings, **Shift+F** goes
full screen, **Shift+M** takes the vocals out and **Shift+R** filters by this
song's range, because `s` and `f` now belong to "Shakira" and "Fallin'".
While singing they are plain `S` and `F` as they always were.

**Shift+Enter queues a song** — or the **+ Queue** button on the bar at the
bottom, for the mouse. Queued songs carry their place in a badge on the cover
and sit in a strip under the search box, each with an &times; to drop it. When
a song finishes, the result card's first button is **Next: whoever is up**, so
Enter moves the evening along instead of repeating the same song. The queue
lives for as long as the tab does and is deliberately not saved: a queue from
last Saturday turning up on a Tuesday is worse than no queue.

**Click a queued song to sing it now**, out of turn. However a song starts —
its turn, a click in the strip, or its own card — it leaves the queue.

**The queue plays itself.** With something queued and nobody singing, a banner
counts down — ten seconds on the song list, twenty on the score card, so the
score gets its moment — and the next song starts. **Start now** skips the wait;
**Not yet** holds it until somebody queues another song. Anyone using the
keyboard or mouse starts the countdown again, so a song never starts under the
hands of somebody choosing one. A browser will not play sound on a page nobody
has clicked since it loaded, so on a TV that was just switched on the banner
waits at **Start now** instead.

**Phones add songs too.** The top bar carries a QR code and a six-letter room
code — click it for a bigger one; the score card and a paused song show it as
well. Anyone
in the room scans it and gets a page with the song list, a search and the
language chips, and taps a song to put it in the queue: **no sign-in**, the
code is the pass. They give a name once, and the queue strip says whose each
song is; a song arriving mid-song is announced on screen ("Ana queued Halo").
A phone can take back the songs it added, and only those; the TV can drop any
song and is the only one that starts them. The phone page has the names only —
the audio, video and covers stay behind the sign-in.

The room belongs to the tab: a reload keeps it (and its code), a new tab or a
new day gets a new one, and a room nobody has used for six hours closes. It
lives in memory on the server (`scripts/roomd.py`), so a restart there closes
every room; the TV opens a new one by itself, with a new code, and the phones
land on a box to type it in. Phones are told when the TV is not connected —
a closed laptop, a closed tab — so nobody queues into silence wondering why.
The countdown carries on while the big QR code is up, and says so inside it. A TV singing from a folder on its own computer gets a room the same way, with
no sign-in: it opens it under `/__room/own/` and brings its song names along,
and its phones see those and never the hosted library. Anyone can open such a
room, so roomd holds them to a budget (rooms, rooms per address, songs) that
cannot push out a room somebody is watching. Without roomd
at all — plain `npm run dev` — there is no QR code and the queue is the tab's,
as before. To try it locally:

    MANIFEST=public/songs.json PORT=8790 python3 -I scripts/roomd.py
    npm run dev          # then open the QR's link, /r/<code>, in another window

Cards also say what they are: how long, whether there is a **video**, the range
the chart asks for (`A2–D4`, so you can pick something you can reach),
**duet (part 1)** where only half the words are this app's to sing, and the
**best score** this browser has seen for the song.

The preview waits for the arrows to stop before it loads anything, so holding a
key down across a row does not start twenty downloads. Rest on a song for a
moment and the other covers fade out, leaving it and its video on screen; move
the selection or scroll the list and they come straight back.

## How the scoring works

Ported from UltraStar Deluxe (`src/base/UNote.pas`, `src/base/URecord.pas`):

| | |
|---|---|
| Maximum score | 10000, of which 1000 is the line bonus |
| Per hit beat | `(9000 / scoreValue) * factor` |
| Note factors | normal 1, golden 2, freestyle 0 |
| Pitch tolerance | `2 - difficulty` semitones (easy 2, medium 1, hard 0) |
| Octave | the sung pitch class is folded into the target note's octave first |
| Line bonus | each line's share, in proportion to the *points* earned on it |
| Timing | `t = GAP/1000 + beat * 60 / (BPM * 4)` |
| Detection beat | half a beat behind the lyric beat (UltraStar's `MidBeatD`) |
| Pitch detection | CAMDF over 49 half-tones from C2, 4096-sample window |

Ratings match the game's: Tone Deaf, Amateur, Wannabe, Rising Star, Hit Artist,
Superstar, Ultrastar.

## What you see while singing

- **Grey bars** are the notes; gold ones are golden notes, worth double.
- **A blue line** is your own pitch, sampled every frame and drawn continuously
  so you can see where you are even between notes and when far off the melody.
  It breaks rather than joining across silence, or across an octave leap in the
  melody, which would otherwise draw a vertical slide you never sang.
- **Green and red blocks** are the scored beats: green hit, red missed.
- **A marker on the right edge** names the note you are singing right now —
  `A3`, `G♯2` — and sits at that pitch on the staff, so you can see how far
  you are from the notes. It is there whether or not the song wants you to
  sing.
- **A level bar** beside your score shows what the microphone is actually
  hearing, with a tick where the noise gate sits: above the tick you are being
  scored, below it you are silence as far as the scoring is concerned. If a
  line is running and nothing has arrived for three seconds it says **"not
  hearing you — press S"**, rather than letting you find out at the end.
- **A long wait says so.** During the intro, or any gap of four seconds or
  more, the screen counts down to the next line and offers &rarr; to skip
  ahead. It only offers it when the key would actually take it — the same test
  decides both, so the screen can never advertise a skip that then refuses.
- **The seek keys say what they did**: "skipped to: *Y nos dieron las diez*",
  "back to the top", "−1:00 &rarr; 2:14", or "nothing to skip — you are
  mid-line" when &rarr; declines, which it does whenever a line is close.
- **Pausing dims the screen** and shows the song, the keys and why nothing is
  moving. The loop keeps drawing while paused, so without that the screen just
  froze — which from across the room is a laptop that has died.
- **While nothing is being sung** — the intro, an instrumental break, the
  run-up to a line — the staff shows the last 6 seconds of your voice as a free
  contour. Hum around and you can find the key before the line starts, or just
  use the long gaps to warm up. The upcoming line's notes stay on screen at
  their real pitches to aim at.
- Nothing is drawn when no pitch is detected at all. If the blue line is
  missing while you sing, the microphone is not reaching the app — check that
  practice mode is off, then lower the noise gate.
- **A microphone that will not open says what to do about it**: "Chrome is
  blocking the microphone. Click the camera icon in the address bar and allow
  it", not `NotAllowedError`.
- **When nobody is listening to you the score says so**: in practice mode, or
  when a microphone never opened, the score reads `–` and the rating reads
  "not scoring" rather than handing out a 0 and "Tone Deaf" for singing the app
  could not hear. The result card says which of the two it was, and there is no
  winner in a two-singer song unless both were actually heard.
- **Long lines are scaled to fit the screen.** The lyric size comes off the
  height, so a wordy line used to run off both edges — the first and last words
  drawn outside the canvas. A complete small line beats a big one with its ends
  missing.

A line keeps the staff until it has actually finished, plus the microphone
delay, so your own line never disappears mid-phrase.

**With two singers there are two staves**, one above the other, and each singer
hits their own copy of the notes rather than sharing one set. Above each staff
is that singer's name, with a dot in the colour their pitch line is drawn in,
and their score and rating on the right of the same row — so whose track is
whose is settled before anyone sings a note. A solo singer's screen is
unchanged: one staff, in the same place, with the big score in the corner.

The two staves show the same melody, because the charts in this library are
written for one voice. Real duet parts — `P1` and `P2` singing different notes
— are a chart feature the parser currently drops; see **Not done yet**.

The song runs to the end of the **track**, not to the end of the last word, so
the outro plays: the last chord, the fade, the big finish. While it plays the
screen says so and counts it down — a frozen-looking laptop after the final
syllable is the thing this replaced — and &rarr; or Esc goes straight to the
score. A chart with an `#END` header ends there instead, which is what the
header is for.

## Keys while singing

| key | what it does |
|---|---|
| &uarr; / &darr; | turn the backing track down or up, in tenths. The laptop is usually across the room; this is saved for the next song |
| M | take the vocals out, or put them back, on a song that has an instrumental. For this song only — the next one starts the way Settings says |
| ? or H | the key map — it pauses the song and shows every key, big enough to read from the sofa |
| &rarr; | skip an instrumental stretch — the intro, or a gap between verses. It never jumps over singing, so it cannot cost points. Once the last word is sung it goes to the score instead, so nobody has to wait out a long fade |
| &larr; | back to the start of the line just sung; press again to keep stepping back, and from the first line back to the top |
| &lt; / &gt; | jump a minute back or forward (`,` and `.` do the same, without Shift) |
| Space | pause and resume |
| S | open Settings without stopping the song — changing microphone takes effect at once |
| F | full screen on or off (works on the song list too) |
| Esc | stop singing and show the score so far; again to the song list. After the last word it is not "stopped early" — the song was finished |

**Tapping the picture** pauses and resumes, which is the only one of these a
phone has. **Finish** on screen does exactly what Esc does. It used to say "Back" and
throw the run away without a word, which meant the only touch target on the
sing screen lost you a score the keyboard would have kept.

The result card also says whether this beat the best score this browser has
seen for the song — **"New best — 640 up on 6,780 by Ana"** — and nothing at
all for a run that was stopped early or sung into a microphone that was not
working.

On the result screen, **Enter** sings it again — or sings the next queued song,
if there is one — and **Esc** goes back to the list. Enter works from across the room because "Sing again" takes the focus
when the card appears.

(On the song list the arrows have their own job — see **Picking a song**.)

Rewinding rolls the score back to where it stood before that line, so a line
sung twice is not paid for twice.

## Singing without the vocals

Songs with a **struck-through microphone** on their card have an instrumental:
the same recording with the singer removed. For those the vocals come in three
levels — **100%, 30% and off** — and the vocals button and **M** step through
them.

Select one and the bar at the bottom has a struck-through microphone button
beside **+** and **&asymp;** (or press Shift+M). The three buttons on that bar
are icons with the words on hover: labelled, they crowded out the name of the
song they belong to; at 30% the button shows the number, since the icon alone
would look like off. The preview plays the level chosen, because the preview is
meant to be what you are about to sing, and the song starts that way. Moving to
another song forgets it.

While singing, **M** or the same button beside **Finish** changes the level at
once, mid-line if need be. On a touch screen, holding that button opens a
slider under it for any level, without pausing; a tap still steps it.

The **Vocals** slider, in Settings, sets the level every song starts at,
anywhere from off to 100%, wherever there is an instrumental: below 100% the
button starts lit. Moved during a song, it changes that song at once. The
button and M still step either way, for that song only — one press does not
change how every song after it starts. A song without an instrumental just
plays the recording. A phone plays one file at a time, so there the slider is
off or on.

### How the levels work

The recording is instrumental + vocals, so playing `recording × g +
instrumental × (1 − g)` gives the vocals at level `g` with nothing new to
generate. But the two share the whole band, so they have to play in lockstep:
a millisecond of drift turns the band into a flanger. Two `<audio>` elements
cannot hold that, so `src/mix.ts` decodes both files whole and starts them on
the same sample through Web Audio, and the level is two gains — which is why
the steps are instant.

What it costs:

- A song with an instrumental downloads and decodes **both** files before it
  starts (about 11 MB, a few seconds on household wifi), and holds ~170 MB of
  decoded audio while it plays.
- The preview streams one file on the `<audio>` element, as it always did, and
  only loads both when 30% is chosen for that song.
- Web Audio may reach the speakers a little earlier or later than the
  `<audio>` element did, so the microphone delay may want a nudge.
- If the mixer fails to load, the song plays on the `<audio>` element instead
  and says so. There the button is on and off only, and a switch swaps the
  file — a gap of a fraction of a second, with the game's clock held while the
  new file loads so nothing is scored against the moment the element reads 0.

### Making the instrumentals

The instrumental is a separate file beside the original, which is never
touched: `<audio name> [INSTR].mp3`, the suffix UltraStar song packs use. A
chart's `#INSTRUMENTAL:` header, if it has one, wins. `scan_songs.py` puts it
in the manifest as `instrumental`.

To make them, install [Demucs](https://github.com/adefossez/demucs) and run

    DEMUCS=~/.venvs/demucs/bin/demucs python3 -I scripts/make_instrumentals.py ~/songs
    ... --only "Back To Black"      # just the folders whose name contains this

It skips songs that already have one, so it can be stopped and restarted.
About a minute per song on a 12-core CPU. The script's docstring has the
install line and says why the MP3 is encoded by ffmpeg and not Demucs: Demucs's
own encoder leaves the result 25 ms behind the original.

## Adding songs

The admin gets an **Add songs** button beside Settings: search
[USDB](https://usdb.animux.de) by artist or title ("Artist - Title" searches
both), press Queue, and the song turns up in the list about two minutes later
— nobody else sees the button. On the server, `scripts/songd.py` takes the
queue one song at a time:

1. **download** — chart, audio, video and art, by
   [USDB Syncer](https://github.com/bohning/usdb_syncer) driven headless
   (`scripts/usdb.py`)
2. **fix** — audio that is not MP3 becomes MP3; AV1, VP9 and HEVC video becomes
   H.264, which every browser plays
3. **separate** — Demucs makes the `[INSTR]` track, and keeps the vocals
4. **timing** — the chart is slid against those separated vocals
   (`scripts/timing.py`). A clear GAP error is fixed in the chart; anything
   less clear is shown with a **Move words** button to try it
5. **publish** — the finished folder is renamed into the library and its row
   added to `songs.json`

Nothing enters the library until all five are done, and a song already there
is never touched. A failed job says why, with Retry, and its log.

**The timing check is cautious on purpose.** It only rewrites `#GAP` when the
singing is found confidently, every 30-second stretch of the song agrees to
within 0.1 s, and the error is under 2 s. Songs repeat, so a search over a
wider range can lock onto the next chorus as confidently as the right one: on
the test set it put "Too Good At Goodbyes" at +10.3 s, all windows agreeing,
when the real error was −0.16 s. So a far match is only ever a suggestion, and
a chart that drifts across the song is reported as one no GAP can fix.

## Getting songs for your own folder

**If you do not program, let Claude do it.** This repository carries
instructions written for it (`.claude/skills/get-songs/SKILL.md`). Download
the repository, open its folder in [Claude Code](https://claude.com/claude-code)
or the Claude desktop app, and say what you want:

> Get me Dancing Queen and three Shakira songs.

It installs what is needed, asks you to make a free account at
[usdb.animux.de](https://usdb.animux.de) — the database the charts come from,
which shows nothing to visitors — and downloads the songs into `~/songs`, each
with its music video and a vocals-off track. Then open the site, choose **Use
songs on this computer**, and pick that folder. The first time takes a while,
mostly installing; after that a song is a minute or two.

**By hand** it is one script, `scripts/get_songs.py`, the same five steps the
server's **Add songs** runs, into a folder of yours:

    python scripts/get_songs.py check                      # what is missing, and how to get it
    python scripts/get_songs.py search "abba - waterloo"
    python scripts/get_songs.py add 4990                   # the number search printed

It needs ffmpeg, USDB Syncer (`pip install usdb_syncer==0.26.0`) in the Python
that runs it, a USDB login in `~/.config/sing/usdb.env`, and optionally
Demucs for the vocals-off track; `check` says which of those are missing and
the skill file has the exact commands. It only ever adds song folders: a song
already there is left alone.

## Fixing a song whose words are out of time

Some charts are written against a different cut of the track, so the lyrics run
early or late. Tick **Chart tuning keys** in Settings, then while the song plays:

| key | what it does |
|---|---|
| **T** | tap it the instant you hear the first word of the line on screen; the gap moves so that word lands exactly there |
| **[** / **]** | nudge the words 10 ms earlier or later — hold Shift for 100 ms |
| **\\** | throw the correction away and go back to the chart as written |

The badge in the corner shows the current correction. Retuning resets the
score for that run, because the beats already judged were judged against the
old alignment.

The tap aligns to the **line on screen**, not to the nearest note. Syllables in
a quick song are only a few hundred milliseconds apart, so nearest-note snaps
to the wrong syllable exactly when the chart is far enough out to need fixing.

Corrections are saved per song in `localStorage`, and — when a dev or preview
server is running — written through to `song-overrides.json` in the project.
`scripts/scan_songs.py` folds that file into the manifest, so a correction made
here ships to everyone on the next deploy instead of living in one browser. The
song library itself is never written to.

If the words start in time and drift further out as the song goes on, the BPM
is wrong, not the gap, and no amount of tuning will fix it.

## Full screen

The music video is **letterboxed**, never cropped or stretched: a clip whose
shape does not match the screen gets black bars rather than losing its edges.
Still cover art still fills the frame, where that is the point.

The canvas backing store follows **both** dimensions of the element. Checking
only the width looked fine until full screen on a laptop, which keeps the width
(the window is already screen-wide) and only grows the height — so the bitmap
stayed at its old height and the browser stretched it to fit.

## How the rating works

The score counts up to 10000 over a whole song, but the **rating** beside it is
judged against what has actually been sung so far: points earned over points on
offer up to this moment, expressed in full-song terms. Sing the first verse
flawlessly and it says Ultrastar straight away, rather than calling you Tone
Deaf until the last chorus because only 2000 of 10000 points exist yet.

At the end the two coincide — everything has been on offer, so the final rating
is exactly what it has always been. No rating is shown until a few hundred
points have been available, since there is nothing to judge before that.

## Microphone

The app asks the browser for whatever the operating system currently calls the
default input, and names it while the song is paused.

Asking with no device at all does **not** do that. Chrome remembers an input
per site and keeps handing that one over, so plugging in a USB microphone and
selecting it in macOS Sound settings changes nothing — it stays on the built-in
one. Chrome exposes a pseudo-device with the id `default` that does follow the
system, and only an `exact` constraint overrides its remembered choice;
`ideal` loses to it. Browsers without that pseudo-device reject `exact`, so the
request falls back to an unconstrained one there.

To use something other than the system default, press **S** and pick it. The
change applies at once, mid-song, without restarting the track.

## Settings worth knowing

- **Microphone delay** — the mic hears the singer later than the speakers play
  the track. Raise it if hits register late. 40–80 ms is usual.
- **Cancel the backing track** — browser echo cancellation. Leave it **on** for
  a laptop's built-in microphone, or the detector scores the recording instead
  of the singer. Turn it **off** with a separate USB microphone. It applies to
  the song already playing, and Settings says underneath both what Chrome
  actually did with the request — asking is not the same as getting it — and,
  if a song has been sung, whether your microphone is really picking the
  speakers up. That second line is measured, not guessed: the song is averaged
  through the stretches where the chart has nobody singing, and opening
  Settings pauses it, so the same microphone sampled there is the room on its
  own. If the two levels match, it is the room, and the noise gate is the
  setting that will help.
- **iPhone and iPad (a workaround, to be removed)** — iOS turns the music
  down, and to mono, the moment a page opens the microphone, and AirPods drop
  to phone-call quality; a web page cannot switch that off (WebKit bugs
  311451, 236219, 282939). `src/ios-audio.ts` softens it: the built-in
  microphone is used rather than a headset's unless one is picked, the audio
  session is nudged the way bug 282939 suggests, and an iPad starts with echo
  cancellation off. The sing screen shows, after the microphone's name, what
  is in force. Delete the file and the lines marked `ios-audio hack` once
  WebKit fixes it.
- **Hear yourself** — your own voice back through the speakers, the way a
  karaoke machine does it. Off by default, and deliberately: a microphone and
  a speaker in one room feed back, so this is for headphones, or a microphone
  well away from the speakers. Echo cancellation on helps, because what the
  canceller removes it cannot howl with. Settings measures the round trip and
  says what it will sound like — under about 30 ms you will not hear it, and
  a Bluetooth speaker will be far enough behind to put you off. It takes
  effect on the song already playing.
- **Noise gate** — raise it in a loud room, lower it for a quiet singer.
- **Practice mode** — no microphone, no scoring.

## Deploying

    ./scripts/deploy.sh                 # dry run
    ./scripts/deploy.sh --go            # the app, gapd, roomd and songd
    ./scripts/deploy.sh --go --push-songs [--video]  # songs only this machine has
    ./scripts/deploy.sh --go --pull-songs            # the server's new songs, here

**The server owns the library.** Songs are added there, from the app, so
`songs.json` is rebuilt from the server's own disk on every deploy and never
sent up. Pushing and pulling songs only ever adds files the other side lacks.

Run on the server itself, the same script copies into place without ssh: it
takes a machine with `/srv/sing/app` on its own disk to be the server
(`HOST=local` says so outright). The song options are refused there.

Serve it over HTTPS — the microphone will not work otherwise. See
`Caddyfile.example` (or `deploy/`, which gates the library on Google accounts
and leaves the app open, for whoever brings a folder of their own); Caddy obtains the certificate itself. The hostname in both comes
from `SITE` in the environment, falling back to an example — set it. Put it
behind a
password and keep it off search engines.

The `.mp4` files in the library have **no audio stream**: the video plays muted
against the `.mp3`, which is what UltraStar does too.

## Layout

    index.html                  Vite entry
    vite.config.ts              build config + the /songs/ dev middleware
    src/types.ts                shared types; SongEntry is the contract with the scanner
    src/parser.ts               UltraStar .txt chart parser
    src/pitch-processor.ts      AudioWorklet pitch detector (CAMDF)
    src/mic.ts                  getUserMedia + worklet plumbing
    src/mix.ts                  recording + instrumental in lockstep, for vocals at 100%, 30% or off
    src/scorer.ts               one singer's scoring; a Game holds one per player
    src/game.ts                 clock, media, canvas rendering
    src/main.ts                 song browser, previews, settings, screens
    src/library.ts              Add songs: USDB search and the download queue (admin only)
    src/local.ts                a folder of songs on the visitor's disk, read and played in the browser
    src/room.ts                 the TV's room: the queue on the server, and the QR code
    remote.html, src/remote.ts  the phone page a QR code opens: pick songs for the TV's queue
    scripts/scan_songs.py       library -> public/songs.json (read only)
    scripts/roomd.py            rooms on the server: the queue phones add to (in memory only)
    scripts/songd.py            the download queue on the server: download, fix, separate, time, publish
    scripts/usdb.py             USDB Syncer, headless: search and download one song
    scripts/get_songs.py        songd's steps from a command line, into a folder of your own
    .claude/skills/get-songs/   how Claude gets songs for somebody who does not program
    scripts/timing.py           a chart's timing against its separated vocals
    deploy/songd/               songd's container: ffmpeg, Demucs, USDB Syncer
    scripts/make_instrumentals.py  Demucs -> "<song> [INSTR].mp3" beside each song (adds files only)
    scripts/deploy.sh           build + rsync to the server
    tests/                      Vitest

### Two things to know before editing


- **`src/pitch-processor.ts` is loaded by URL into the audio thread**, via
  `?worker&url` in `src/mic.ts`, and is bundled as its own self-contained
  chunk. Keep its globals declared locally and give it no *runtime* imports;
  `import type` is erased by `verbatimModuleSyntax` and is safe (it is how
  `PitchMessage` reaches it). The messages it posts are typed, so a renamed
  field fails the build rather than silently stopping the scoring.
- **`SongEntry` in `src/types.ts` mirrors `scan_songs.py`'s output.** Change
  either and you must change both, and bump `MANIFEST_VERSION` in both — the app
  refuses to start on a mismatch instead of failing later on a missing field.

## Not done yet

- Duets: the one duet chart in the library is sung as the P1 part only.
- Rap notes (`R`/`G`) are scored like normal notes rather than ignoring pitch.
- One singer at a time; no profiles or high-score table.
- The CAMDF loop is only testable in a browser; extracting it into a pure
  function would let Vitest cover it.
- The `/songs/` dev middleware follows symlinks out of the library, does not
  destroy its read stream when a client aborts, and 500s on a malformed
  percent-escape. Dev and preview only — production is Caddy serving static
  files — so these are deliberately left.
- An empty `#END:` header is treated as `END = 0` by the parser (the song would
  finish instantly) while the scanner treats it as absent. No chart in the
  library has one, but a hand-edited USDB chart could.
- Settings read from localStorage are not validated; a `difficulty` outside
  0..2 would make every song score zero.

## Licence

GPL-2.0-or-later. See [LICENSE](LICENSE).

The scoring, the pitch detection and the chart parsing are ported from
[UltraStar Deluxe](https://github.com/UltraStar-Deluxe/USDX) — `UNote.pas`,
`URecord.pas`, `USong.pas`, `UBeatTimer.pas` and `UScreenSingController.pas`,
cited by line throughout the source. USDX is GPL-2.0-or-later, so this is too:
a port of its rules is a derivative work of it, and the same licence is the
honest way to carry that. The comments naming the Pascal it came from are the
attribution, and they are worth keeping for their own sake — they are why the
numbers here match what the desktop game does.
