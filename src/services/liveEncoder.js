import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { FFMPEG_PATH } from '../config/constants.js';

// No delivery of transport-scrambled packets, including a switch to pay TV
// midway through a programme. Network chunk boundaries need not match packets.
async function* clearTransport(input) {
  let offset = 0;
  for await (const chunk of input) {
    for (let i = -offset; i < chunk.length; i += 188) {
      if (i >= 0 && chunk[i] !== 0x47) throw new Error('Invalid stream');
      if (i + 3 >= 0 && i + 3 < chunk.length && chunk[i + 3] & 0xc0) throw new Error('Protected stream');
    }
    offset = (offset + chunk.length) % 188;
    yield chunk;
  }
}

export function startEncoder(input, directory, profile, audioTrack, stop) {
  const [width, height, bitrate] = profile === '720p' ? [1280, 720, 2500] : [1920, 1080, 6000];
  const filters = [
    'showinfo=checksum=0',
    'bwdif=mode=send_frame:deint=interlaced',
    "fps='min(source_fps,30)'",
    `scale='min(iw,${width})':'min(ih,${height})':force_original_aspect_ratio=decrease:force_divisible_by=2`
  ];
  const child = spawn(FFMPEG_PATH, [
    '-hide_banner', '-nostdin', '-nostats', '-max_alloc', '67108864', '-filter_threads', '1',
    '-threads', '2', '-max_pixels', '8850000', '-max_streams', '64', '-probesize', '2000000', '-analyzeduration', '1500000',
    '-protocol_whitelist', 'pipe', '-re', '-f', 'mpegts', '-i', 'pipe:0',
    '-map', '0:v:0', '-map', `0:a:${audioTrack}`, '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
    '-threads:v', '2', '-pix_fmt', 'yuv420p', '-profile:v', 'main', '-level:v', '4.0',
    '-g', '60', '-keyint_min', '1', '-sc_threshold', '0', '-force_key_frames', 'expr:gte(t,n_forced*2)',
    '-b:v', bitrate + 'k', '-maxrate', bitrate + 'k', '-bufsize', (2 * bitrate) + 'k',
    '-c:a', 'aac', '-profile:a', 'aac_low', '-ac', '2', '-ar', '48000', '-b:a', '128k',
    '-max_muxing_queue_size', '256', '-max_interleave_delta', '2000000',
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6', '-hls_flags', 'temp_file+independent_segments+omit_endlist',
    '-hls_segment_filename', 'part%d.ts', 'index.m3u8'
  ], { cwd: directory, stdio: ['pipe', 'ignore', 'pipe'] });

  // Inspect decoded frame metadata too, in case HDR begins after an SDR intro.
  // Never send FFmpeg output or free-form provider metadata to logs or clients.
  let tail = '';
  let failure = 415;
  const encoder = { child, inputInfo: '', firstFrame: null };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    const text = tail + chunk;
    tail = text.slice(-96);
    if (/smpte2084|arib-std-b67|bt2020|dovi|dolby vision|mastering display|hdr10/i.test(text)) return stop(415);
    if (/unknown encoder|error initializing output|no such filter|error opening encoder/i.test(text)) failure = 503;
    if (!encoder.firstFrame) {
      encoder.inputInfo = (encoder.inputInfo + chunk).slice(0, 32768);
      if (/Parsed_showinfo[^\n]*pts_time:/.test(text)) encoder.firstFrame = Date.now();
    }
  });
  child.on('error', () => stop(503));
  child.on('close', () => stop(failure));
  pipeline(input, clearTransport, child.stdin).catch(() => stop(failure));
  return encoder;
}

// Keep expired segments for a segment plus the longest published playlist
// (six ~2s segments). FFmpeg's deletion threshold alone can evict them sooner.
export async function maintainSpool(directory, retired) {
  const now = Date.now();
  const playlist = join(directory, 'index.m3u8');
  const files = await readdir(directory);
  if (files.length > 40) return false;
  const sequence = files.includes('index.m3u8')
    ? Number((await readFile(playlist, 'utf8')).match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)?.[1]) : 0;
  if (!Number.isSafeInteger(sequence)) return false;
  if (files.includes('index.m3u8') && now - (await stat(playlist)).mtimeMs > 15000) return false;
  let bytes = 0;
  for (const file of files) {
    const part = /^part(\d+)\.ts$/.exec(file);
    const path = join(directory, file);
    try { bytes += (await stat(path)).size; }
    catch (error) {
      if (file.endsWith('.tmp') && error.code === 'ENOENT') continue; // Atomic FFmpeg rename.
      throw error;
    }
    if (!part) continue;
    if (Number(part[1]) >= sequence) continue;
    if (!retired.has(file)) retired.set(file, now);
    if (now - retired.get(file) > 20000) {
      await unlink(path);
      retired.delete(file);
    }
  }
  return bytes <= 64 * 1024 * 1024;
}
