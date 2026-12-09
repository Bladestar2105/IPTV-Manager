import { describe, it, expect } from 'vitest';
import { ChannelMatcher } from '../src/services/channelMatcher.js';

for (const method of ['match', 'suggest']) {
  describe(`ChannelMatcher.${method} explicit ID identity`, () => {
    const run = (matcher, name, id) => method === 'match'
      ? [matcher.match(name, id)]
      : matcher.suggest(name, id);
    const collision = [
      { id: 'ZDF.de', name: 'Upper feed', source_id: 1 },
      { id: 'zdf.de', name: 'Lower feed', source_id: 2 }
    ];

    it.each(['ZDF.de', 'zdf.de'])('prefers the exact spelling %s over another-case ID', id => {
      const [result] = run(new ChannelMatcher(collision), 'Unknown 927', id);

      expect(result.epgChannel.id).toBe(id);
      expect(result.confidence).toBe(1);
      expect(result.method).toBe('exact_tvg_id');
    });

    it('accepts a case-only ID when the catalog has one distinct spelling', () => {
      const [result] = run(new ChannelMatcher([collision[0]]), 'Unknown 927', 'Zdf.de');

      expect(result.epgChannel.id).toBe('ZDF.de');
      expect(result.confidence).toBe(1);
      expect(result.method).toBe('exact_tvg_id');
    });

    it('does not treat identical IDs from different sources as ambiguous', () => {
      const [result] = run(new ChannelMatcher([
        collision[0], { ...collision[0], source_id: 3 }
      ]), 'Unknown 927', 'Zdf.de');

      expect(result.epgChannel.id).toBe('ZDF.de');
      expect(result.confidence).toBe(1);
      expect(result.method).toBe('exact_tvg_id');
    });

    it('does not invent an exact ID match for an ambiguous case-only spelling', () => {
      const results = run(new ChannelMatcher(collision), 'Unknown 927', 'Zdf.de');

      expect(results.every(result => result.method !== 'exact_tvg_id')).toBe(true);
      expect(results.every(result => result.confidence !== 1)).toBe(true);
    });

    it('keeps case ambiguity after another source repeats one colliding ID', () => {
      const results = run(new ChannelMatcher([
        ...collision, { ...collision[0], source_id: 3 }
      ]), 'Unknown 927', 'Zdf.de');

      expect(results.every(result => result.method !== 'exact_tvg_id')).toBe(true);
      expect(results.every(result => result.confidence !== 1)).toBe(true);
    });

    it('continues normal name matching when a supplied case-only ID is ambiguous', () => {
      const [result] = run(new ChannelMatcher(collision), 'DE| Upper feed', 'Zdf.de');

      expect(result.epgChannel.id).toBe('ZDF.de');
      expect(result.confidence).toBe(1);
      expect(result.method).toBe('exact_with_language');
    });
  });
}
