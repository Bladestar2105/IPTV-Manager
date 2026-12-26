import { expect, test } from 'vitest';
import { needsVideoConversion } from '../src/utils/liveVideo.js';

function programMap(video) {
  const packet = Buffer.alloc(188, 0xff);
  packet.set([0x47, 0x50, 0, 0x10, 0, 2, 0xb0, 23, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0,
    0x0f, 0xe1, 1, 0xf0, 0, video, 0xe1, 0, 0xf0, 0]);
  return packet;
}

test('requests conversion only for recognized incompatible video in a complete TS program map', () => {
  expect(needsVideoConversion(programMap(0x02), true)).toBe(true);
  expect(needsVideoConversion(programMap(0x24), false)).toBe(true);
  expect(needsVideoConversion(programMap(0x24), true)).toBe(false);
  for (const type of [0x1b, 0x0f, 0x81]) expect(needsVideoConversion(programMap(type), false)).toBe(false);
  const packet = programMap(0x02);
  expect(needsVideoConversion(packet.subarray(0, 187), false)).toBe(false);
  packet[7] = 192;
  expect(needsVideoConversion(packet, false)).toBe(false);
  packet[4] = 255;
  expect(needsVideoConversion(packet, false)).toBe(false);
});
