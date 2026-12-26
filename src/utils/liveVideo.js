// mpegts.js silently discards MPEG-2 video. Look for an intact program map in
// the initial TS packets. An unknown or split map always leaves playback alone.
export function needsVideoConversion(prefix, supportsHevc) {
  for (let offset = 0; offset + 188 <= prefix.length; offset += 188) {
    const packet = prefix.subarray(offset, offset + 188);
    if (packet[0] !== 0x47) return false;
    if ((packet[1] & 0xc0) !== 0x40 || (packet[3] & 0xd0) !== 0x10) continue;
    const payload = 4 + ((packet[3] & 0x20) ? 1 + packet[4] : 0);
    const start = payload + 1 + packet[payload];
    if (packet[start] !== 2 || (packet[start + 1] & 0xf0) !== 0xb0 || !(packet[start + 5] & 1)) continue;
    const end = start + 3 + ((packet[start + 1] & 15) << 8) + packet[start + 2];
    if (end > packet.length || end < start + 16) continue;
    let pos = start + 12 + (packet.readUInt16BE(start + 10) & 0xfff);
    while (pos + 5 <= end - 4) {
      const type = packet[pos];
      pos += 5 + (packet.readUInt16BE(pos + 3) & 0xfff);
      if (pos > end - 4 || type === 0x1b) return false;
      if (type === 0x02 || type === 0x24) return type === 0x02 || !supportsHevc;
    }
  }
  return false;
}
