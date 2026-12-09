import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/epgService.js', () => ({ loadAllEpgChannels: vi.fn() }));
const { matchChannels } = await import('../src/workers/epgWorker.js');

const catalog = (id, name, has_programmes = true) => ({ id, name, has_programmes });
const mapped = (epg_id, native = epg_id, name = 'DE┃ ZDF HD') => ({
  id: 1, name, epg_id: native, epg_channel_id: native, mapping_id: 7, mapped_epg_id: epg_id,
});

describe('EPG mapper repairs', () => {
  it('repairs a missing mapped ID with one programme-backed case equivalent', () => {
    expect(matchChannels([mapped('zdf.de')], [catalog('ZDF.de', 'DE - ZDF')]).updates)
      .toEqual([{ pid: 1, eid: 'ZDF.de' }]);
  });

  it('preserves an existing selected ID even while its programme feed is empty', () => {
    expect(matchChannels([mapped('zdf.de')], [catalog('zdf.de', 'ZDF', false), catalog('ZDF.de', 'DE - ZDF')]).updates)
      .toEqual([]);
  });

  it('preserves a differing manual choice when only the provider name has a new match', () => {
    expect(matchChannels([mapped('chosen-manual-id', 'native-id')], [catalog('replacement', 'DE┃ ZDF HD')]).updates)
      .toEqual([]);
  });

  it('repairs a missing native-equivalent mapping with an exact full channel name', () => {
    expect(matchChannels([mapped('old-id')], [catalog('replacement', 'DE┃ ZDF HD')]).updates)
      .toEqual([{ pid: 1, eid: 'replacement' }]);
  });

  it('does not guess between different IDs with the same case-insensitive spelling', () => {
    expect(matchChannels([mapped('Zdf.de')], [catalog('ZDF.de', 'DE┃ ZDF HD'), catalog('zdf.de', 'Other ZDF')]).updates)
      .toEqual([]);
  });

  it('deduplicates the same XMLTV ID supplied by multiple sources', () => {
    expect(matchChannels([mapped('zdf.de')], [catalog('ZDF.de', 'ZDF'), catalog('ZDF.de', 'DE - ZDF')]).updates)
      .toEqual([{ pid: 1, eid: 'ZDF.de' }]);
  });

  it('does not replace a mapped ID with a catalogue-only spelling match', () => {
    expect(matchChannels([mapped('zdf.de')], [catalog('ZDF.de', 'ZDF', false)]).updates).toEqual([]);
  });

  it('prefers populated guide candidates over a native catalogue-only placeholder', () => {
    const channel = { id: 1, name: 'DE┃ RTL HD', epg_id: 'rtl.de' };
    expect(matchChannels([channel], [catalog('rtl.de', 'RTL HD', false), catalog('synthetic-rtl', 'DE┃ RTL HD')]).updates)
      .toEqual([{ pid: 1, eid: 'synthetic-rtl' }]);
  });

  it('retains API-only catalogue matching when no populated guide exists', () => {
    expect(matchChannels([{ id: 1, name: 'RTL HD', epg_id: 'rtl.de' }], [catalog('rtl.de', 'RTL HD', false)]).updates)
      .toEqual([{ pid: 1, eid: 'rtl.de' }]);
  });

  it('keeps an exact native spelling when only its different-case neighbour has programmes', () => {
    expect(matchChannels([{ id: 1, name: 'Unknown 927', epg_id: 'zdf.de' }], [
      catalog('ZDF.de', 'Unrelated upper feed'), catalog('zdf.de', 'Unrelated lower feed', false),
    ]).updates).toEqual([{ pid: 1, eid: 'zdf.de' }]);
  });

  it('does not turn a full-catalog case collision into a unique populated ID shortcut', () => {
    expect(matchChannels([{ id: 1, name: 'Unknown 927', epg_id: 'Zdf.de' }], [
      catalog('ZDF.de', 'Unrelated upper feed'), catalog('zdf.de', 'Unrelated lower feed', false),
    ]).updates).toEqual([]);
  });

  it('retains a channel API-only native ID when an unrelated guide is populated', () => {
    expect(matchChannels([{ id: 1, name: 'API News', epg_id: 'api-news' }], [
      catalog('unrelated', 'Unrelated 927'), catalog('api-news', 'API News', false),
    ]).updates).toEqual([{ pid: 1, eid: 'api-news' }]);
  });

  it('preserves an explicit empty mapping', () => {
    expect(matchChannels([mapped('', 'zdf.de')], [catalog('ZDF.de', 'DE┃ ZDF HD')]).updates).toEqual([]);
  });
});
