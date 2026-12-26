# Web Player validation

## Browser and media

Local run on 2026-12-26 with macOS arm64, Node 26.8.2, Chromium 148 and
FFmpeg/ffprobe 9.1. Run `node scripts/playwright_audio_smoke.mjs` after
installing the [test prerequisites](DEVELOPMENT.md). The fixture generates
1536×864 video at 25 fps in real time, with 440 Hz and 880 Hz audio tracks.

| Action | First decoded picture with tone | Video |
| --- | ---: | --- |
| Auto, H.264 + AAC | 249 ms | Direct 1536×864 |
| Auto, MPEG-2 + AAC | 3,125 ms | HLS 1280×720 |
| Select 880 Hz on the converted stream | 2,992 ms | HLS 1280×720 |
| Force, H.264 + AAC | 2,962 ms | HLS 1536×864 |

These are individual measurements, including UI interaction. The check also
requires the media clock to advance over one second. A presented frame around
14 seconds into the 720p stream was about 2.92 seconds behind the paced
generator, estimated from generator start time and browser frame timestamp.
The on-screen delay instead measures distance to the published seekable edge.
FFprobe found a keyframe at segment start, 8-bit H.264 Main 4:2:0, stereo
AAC-LC and a 21 ms offset between first audio and video timestamps. Separate
AAC, AC-3 and E-AC-3 audio repair controls decoded the expected 440 Hz tone.

Two independent browser profiles exercised explicit code approval with TOTP,
remote revocation during playback, manual sign-in, logout and manual code
entry while already signed in. The approving browser could not fetch the
other browser's converted segment. Only the player received a player session.

Additional local Playwright checks used the same live fixture. WebKit 26.4
advanced past five seconds at 1280×720 using native HLS in both Auto and
Force. In Chromium, simulated HTTP 401, 403, 429 and 502 during direct
play did not start conversion. A simulated busy encoder allowed a manual
retry, followed by a switch back to direct play.

Headless Firefox 150.0.2 buffered the HLS segments but presented no frames.
Standalone MP4 with and without audio and a VP9 WebM control also presented
zero frames in this runner. Firefox playback remains unverified. The player
timed out and released the conversion instead of reporting success.

## Multi-process checks

An additional local run used two Manager processes sharing a temporary data
directory, alternating media requests between processes. The input was paced
MPEG-2 + E-AC-3. With Redis 8.12.2 and 720p, a single upstream connection
and reservation served 36 playlists and 186 successful segment requests.
The first playlist arrived in 2.875 s. Media sequence advanced from 0 to 13.
All 19 distinct segments started on keyframes. A/V offsets ranged from
−16 to +21 ms. Retired media remained available during the grace period.
After stop the old playlist returned HTTP 410.

Peak sampled encoder RSS was 61,744 KiB, CPU 17.5% as reported by `ps`,
and spool usage 11,167,846 bytes across up to 17 files. These samples are
host-specific. With SQLite and original resolution the first playlist
arrived in 2.889 s and the abandoned stream was released after about 28 s
from the final check. A delayed HEVC + E-AC-3 source with a 6 s header wait
started in 9.24 s. A stalled input timed out after about 25 s.

## Limits

These results cover a local test pattern and browser-decoded audio. Physical
speakers, mobile networks, camera scanning, native TV browsers and in-vehicle
displays still require device tests. On supported vehicle hardware, test only
while parked, respect display restrictions and record the software build,
sound route, switching behavior and logout/reopen results.
