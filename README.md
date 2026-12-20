# Chord Player 🎵

**A music player for iPhone. Install it from Safari: no App Store, no Mac, no account.**
Import your own songs from the Files app, then play them offline with lock-screen controls, synced lyrics, playlists and a queue you can reorder.

![Chord Player screenshots](screenshots/banner.png)

**▶ Open the app:** https://jivasrohith25.github.io/chord-player/

---

## Install on iPhone (30 seconds)
1. Open the link above in **Safari**.
2. Tap the **Share** button, then **Add to Home Screen**, then **Add**.
3. Open **Chord** from your Home Screen. It runs full-screen like a normal app.
4. Tap **+ Add music** and pick songs from Files (iCloud Drive, On My iPhone, a USB drive, …).

Your songs are stored inside the app on your phone. Nothing is uploaded anywhere.

## Features
| | |
|---|---|
| 🎧 **Formats** | MP3, M4A/AAC, FLAC, WAV |
| 🏷️ **Tags** | Reads title, artist, album, track number and cover art (ID3v2, MP4, FLAC) |
| 🏠 **Home** | Listen again, Your top songs, Recently added, Albums, Artists |
| 📚 **Library** | Songs, Albums, Artists, Playlists, Liked songs, plus search |
| ⏯️ **Player** | Shuffle, repeat all/one, seek, background playback, lock-screen and Control Center controls |
| 📜 **Lyrics** | Time-synced lyrics from [LRCLIB](https://lrclib.net), tap a line to jump, ±0.5 s offset per song, saved for offline use |
| 📋 **Queue** | Play next, add to queue, reorder, remove |
| 🌙 **Sleep timer** | 15/30/45/60 min, or at the end of the song |
| ✈️ **Offline** | Everything works offline after the first visit (except fetching new lyrics) |

Tip: press and hold a song, or tap **⋯**, for more options.

| Home | Player | Lyrics | Library | Queue |
|---|---|---|---|---|
| ![](screenshots/home.png) | ![](screenshots/player.png) | ![](screenshots/lyrics.png) | ![](screenshots/library.png) | ![](screenshots/queue.png) |

## Privacy
- Song files never leave your phone. They're kept in the app's own storage (IndexedDB).
- The only network request is the lyrics lookup: when you open Lyrics, the song's **title, artist, album and duration** are sent to `lrclib.net`.

## Self-host / develop
Plain HTML, CSS and JS, with no build step and no dependencies.
```bash
python -m http.server 8000   # then open http://localhost:8000
```
iPhone install needs HTTPS, so host it on GitHub Pages, Netlify or similar.

### Tests
`tests/test.html` runs 35 checks in a real browser: tag parsing for MP3/M4A/FLAC, cover art, playback of each format, auto-advance, repeat, shuffle, queue, likes, playlists, every screen, search, the LRC parser, delete, persistence after reload, service worker and offline cache.
```bash
python -m http.server 8765
# open http://127.0.0.1:8765/tests/test.html — results appear at the top of the page
```

## Background
Inspired by the feature set of the Android player BitChord (local library, synced lyrics with offset, queue, shuffle/repeat). This is an independent implementation written from scratch, with no code or assets from that app. Streaming-service features, karaoke stem separation, beat-matched AutoMix, bit-perfect USB DAC output and Cast are not included: they need native code, or audio and device access that iOS doesn't give web apps.

## Known limitations
- iOS can clear a website's storage if you don't open it for a long time. **Install it to the Home Screen**, which keeps storage much longer, and keep your original files.
- Tested in desktop Chrome (automated) and iPhone-sized layouts. Safari-specific behavior has not been checked on a physical iPhone yet. Please open an issue if something misbehaves.

## License
MIT
