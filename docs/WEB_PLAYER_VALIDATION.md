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

## Review follow-up on 2026-12-26

### Regression commands and results

The local macOS arm64 run used Node 26.8.2, Redis 8.12.2 on an isolated
Unix socket, FFmpeg/ffprobe 9.1 and Chromium 148. Set `REDIS_TEST_BINARY`
to a working local Redis executable or wrapper before running the suite.

```sh
npm run lint
DATA_DIR="$(mktemp -d)" REDIS_TEST_BINARY="$REDIS_TEST_BINARY" npm test
npm run build
npm audit
npm audit --omit=dev
DATA_DIR="$(mktemp -d)" npm run test:playwright:smoke
DATA_DIR="$(mktemp -d)" npm run test:playwright:ai
node scripts/playwright_audio_smoke.mjs
docker build --pull --progress=plain -t iptv-pr659-runtime:local .
docker run --rm --tmpfs /data --security-opt seccomp=./docker/ai-seccomp.json --security-opt apparmor=iptv-manager-ai iptv-pr659-runtime:local node scripts/check-ai-runtime.mjs
```

All 217 suites passed with 2,985 passing tests. The one skip was the
Linux-only bubblewrap process-tree test on macOS. The Docker preflight ran
separately on Linux with the supplied AppArmor profile loaded on the daemon
host. Lint, build, the browser checks and the synthetic AI interface test
passed. Both audits reported zero known dependency vulnerabilities.

### Connection ownership

Before the fix, two same-account devices on one IP could replace one
another on different channels or share a single slot on the same channel.
Both SQLite and Redis reproduced the problem. Regression tests exercise
both limits, channel changes, legacy sessions, parallel segment requests,
stale entries, failed termination acknowledgements and administrator stop.

An additional two-process loopback check used separate sign-ins, two live
channels and one account with two slots. It passed with SQLite and Redis
8.12.2. Device B kept its direct stream while A changed to B's channel,
converted to HLS, stopped, resumed direct play and signed out. Ten parallel
segment reads split between workers reused A's slot. A second conversion
was denied. Lowering either limit to one blocked another device. Rotating
the account token version left zero input connections and zero reservations.
Two Chromium contexts also played the same channel simultaneously. B's
video kept advancing after A switched to 720p HLS and logged out. In a
separate check, requesting live MP4 without a transcode flag closed the
previous same-device TS response and delivered an MP4 header.

### Real encoding

The Ubuntu validation job runs the following smoke with the system binaries.
Each run uses isolated data and a loopback source. The two timings measure
the request through receipt of the playlist URL, first before explicit stop
and then before revocation.

```sh
FFMPEG_BIN=/usr/bin/ffmpeg FFPROBE_BIN=/usr/bin/ffprobe node scripts/playwright_audio_smoke.mjs --live-smoke
```

| Local Linux ARM64 container | FFmpeg and ffprobe | First start | Second start |
| --- | --- | ---: | ---: |
| Ubuntu 24.04, Node 24.24.0 | 6.1.1-3ubuntu5 | 2,903 ms | 2,919 ms |
| Docker runtime with the two smoke scripts copied in | 9.1 | 2,809 ms | 2,912 ms |

Both runs verified H.264 + AAC direct play before and after converting
paced MPEG-2 + E-AC-3. Three advancing segments each began on a keyframe.
FFprobe reported 1280×720 at 25 fps, H.264 Main yuv420p and stereo AAC-LC.
Video minus audio start times were +21, −5 and −11 ms. Anonymous access
failed. Stop and logout released the process, spool, lease and reservation.
The Docker runtime also passed the non-root SQLite temporary table,
standalone Compose and restricted AppArmor/seccomp sandbox checks.

### Browser startup

The Chromium test used the browser's default autoplay policy and simulated
a rejected play promise on the player element. The 20-second deadline
stopped a conversion after 12 playlist requests. Manual retry acquired a
fresh session. The translated **Play** action started video with the 440 Hz
tone, and pause and resume preserved the session. The direct and automatic
720p controls reached the first picture with tone in 270 ms and 3,143 ms.
Estimated 720p delay at 14 s was 2,887 ms. A separate WebKit 26.4
check exercised the same Play action and pause/resume. Rapid profile, audio
and channel changes in Chromium produced five successful starts and five
confirmed stops. Switching channels and then changing Force to Off during
a pending start stopped the old conversion and played the selected channel
directly once. No vehicle hardware was involved.

## Mobile browsers

On 2026-12-27 the German player ran against a temporary local Manager with
220 synthetic live channels, 200 initially rendered. The test used the
browser's own video controls and the simulator's software keyboard.
The dimensions below are CSS pixels, rounded to the nearest pixel.

| Environment | Portrait player before → after | Landscape player | Landscape guide, visible channel list height |
| --- | --- | --- | --- |
| Xcode Simulator, iPhone 16, iOS 27.3, Safari | 393×12 → 393×221 | 456×226 | 115 |
| Android Emulator, Pixel 8, Android 16 (API 36), Chrome 133 | 412×14 → 412×232 | 586×197 | 103 |

Both browsers showed two complete guide rows and kept the channel list and
programs aligned during a swipe. Submitting a search dismissed the keyboard.
Rotating back to portrait restored the player above the list.

Safari played a 960×540 H.264/AAC live playlist with two-second segments
through the Manager proxy. Its native fullscreen frame count rose from 810
to 1,035. Dismissing fullscreen paused the video and tapping Play resumed it.
Chrome played 1536×864 MPEG-TS, advanced from 805 to 973 frames in native
fullscreen and continued inline. Both browsers also played a forced 720p
conversion in fullscreen. On iOS the video continued through rotation into
portrait and back to landscape in fullscreen. Physical AirPlay receivers
and older iOS versions were not tested.

## Limits

These results cover a local test pattern and browser-decoded audio. Physical
speakers, mobile networks, camera scanning, native TV browsers and in-vehicle
displays still require device tests. On supported vehicle hardware, test only
while parked, respect display restrictions and record the software build,
sound route, switching behavior and logout/reopen results.
