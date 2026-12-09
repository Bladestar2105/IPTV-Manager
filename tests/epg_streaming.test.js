import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import fs from 'fs';
import { Readable } from 'stream';

const { TEST_DATA_DIR } = vi.hoisted(() => {
  const fsModule = require('fs');
  const osModule = require('os');
  const pathModule = require('path');
  return { TEST_DATA_DIR: fsModule.mkdtempSync(pathModule.join(osModule.tmpdir(), 'iptv-epg-streaming-')) };
});

// Mock constants BEFORE imports
vi.mock('../src/config/constants.js', async () => {
  const path = await import('path');
  return {
    DATA_DIR: TEST_DATA_DIR,
    EPG_DB_PATH: path.join(TEST_DATA_DIR, 'epg.db')
  };
});

// Mock network
vi.mock('../src/utils/network.js', async importOriginal => ({
  ...(await importOriginal()),
  fetchSafe: vi.fn(),
  httpAgent: {},
  httpsAgent: {}
}));

import db, { initDb } from '../src/database/db.js';
import { initEpgDb, default as epgDb } from '../src/database/epgDb.js';
import { loadAllEpgChannels, importEpgFromUrl, getEpgXmlForChannels, getEpgPrograms, getProgramsScheduleForChannels, getProgramsNow, getEpgProgramsForChannels, getEpgProgramsPage, selectEpgChannels } from '../src/services/epgService.js';
import { guideRequests } from '../src/services/epgSelection.js';
import { fetchSafe } from '../src/utils/network.js';

describe('EPG Streaming Optimization', () => {
  beforeAll(() => {
    initDb(true);
    initEpgDb();
    db.exec(`INSERT INTO epg_sources (id,name,url) VALUES (1,'One','https://one.test'),(2,'Two','https://two.test');
      INSERT INTO providers (id,name,url,username,password) VALUES (2,'Provider','https://panel.test','u','p');`);
  });

  beforeEach(() => {
    // Clear DB
    epgDb.prepare('DELETE FROM epg_channels').run();
    epgDb.prepare('DELETE FROM epg_programs').run();
    vi.clearAllMocks();
  });

  afterAll(() => {
    epgDb.close();
    db.close();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  it('redacts embedded links in XMLTV and player guide text without modifying the source', async () => {
    const now = Math.floor(Date.now() / 1000);
    const text = 'Info & https://panel.test/?token=private';
    epgDb.prepare("INSERT INTO epg_channels(id,name,source_type,source_id) VALUES ('news',?,'custom',1)").run(text);
    epgDb.prepare("INSERT INTO epg_programs(channel_id,source_type,source_id,start,stop,title,desc) VALUES ('news','custom',1,?,?,?,?)")
      .run(now - 60, now + 60, text, text);
    const requests = guideRequests([{ epg_id: 'news' }]);
    let xml = '';
    for await (const chunk of getEpgXmlForChannels(requests)) xml += chunk;
    for (const tag of ['display-name', 'title', 'desc']) expect(xml).toContain(`<${tag}>Info &amp; [redacted]</${tag}>`);
    const expected = { title: 'Info & [redacted]', desc: 'Info & [redacted]' };
    expect(JSON.parse(getProgramsNow().json_data).news).toMatchObject(expected);
    expect(JSON.parse(getProgramsScheduleForChannels(now - 120, now + 120, requests).json_data).news[0]).toMatchObject(expected);
    expect(epgDb.prepare('SELECT title FROM epg_programs').get().title).toBe(text);
  });

  it('distinguishes populated guide IDs from catalog-only and expired entries for mapping', async () => {
    epgDb.exec(`INSERT INTO epg_channels(id,name,source_type,source_id) VALUES
      ('current','Current','custom',1),('current','Current API','provider',2),
      ('empty','Empty','provider',2),('expired','Expired','custom',1);`);
    const now = Math.floor(Date.now() / 1000);
    const insert = epgDb.prepare(`INSERT INTO epg_programs(channel_id,source_type,source_id,start,stop,title)
      VALUES(?,?,?,?,?,?)`);
    insert.run('current', 'custom', 1, now - 60, now + 3600, 'Now');
    insert.run('expired', 'custom', 1, now - 7200, now - 3600, 'Past');
    const channels = await loadAllEpgChannels({ includeProgrammeAvailability: true });
    expect(channels.filter(channel => channel.id === 'current').map(channel => channel.has_programmes)).toEqual([1, 0]);
    expect(channels.filter(channel => channel.id !== 'current').map(channel => channel.has_programmes)).toEqual([0, 0]);
    expect((await loadAllEpgChannels()).every(channel => !Object.hasOwn(channel, 'has_programmes'))).toBe(true);
  });

  it('uses the same current source for each XMLTV channel, icon and all retained programmes', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const [type, id, name] of [['custom', 1, 'Custom'], ['provider', 2, 'Native'], ['provider', 99, 'Deleted']]) {
      epgDb.prepare('INSERT INTO epg_channels VALUES (?, ?, ?, ?, ?, ?)').run('news', name, name, type, id, now);
      for (const start of [now - 3600, now + 3600]) {
        epgDb.prepare('INSERT INTO epg_programs(channel_id,source_type,source_id,start,stop,title,guide_verified) VALUES (?,?,?,?,?,?,1)')
          .run('news', type, id, start, start + 1800, name);
      }
    }
    expect((await loadAllEpgChannels()).map(row => row.name)).toEqual(['Custom', 'Native']);
    const read = async preferred => {
      let xml = '';
      for await (const chunk of getEpgXmlForChannels(preferred || new Set(['news']), logo => logo)) xml += chunk;
      return xml;
    };
    const preferred = guideRequests([{ epg_id: 'news', provider_id: 2 }, { epg_id: 'news', provider_id: 99 }]);
    const xml = await read(preferred);
    expect(xml).toContain('<channel id="news">');
    expect(xml).toContain('<icon src="Native"');
    expect(xml.match(/<title>Native<\/title>/g)).toHaveLength(2);
    expect(xml).not.toMatch(/Custom|Deleted/);
    expect(await read()).not.toMatch(/Native|Deleted/);
    epgDb.prepare("DELETE FROM epg_programs WHERE source_type = 'provider' AND start > ?").run(now);
    expect(await read(preferred)).toContain('<title>Custom</title>');
  });

  it('keeps only non-overlapping authorized catch-up history across guide readers', async () => {
    const now = Math.floor(Date.now() / 1000);
    epgDb.exec(`INSERT INTO epg_channels(id,name,source_type,source_id) VALUES
      ('news','Mapped','custom',1),('news','Provider','provider',2);`);
    const add = epgDb.prepare('INSERT INTO epg_programs(channel_id,source_type,source_id,start,stop,title,guide_verified) VALUES (?,?,?,?,?,?,1)');
    add.run('news','custom',1,now - 3600,now - 1800,'Past');
    add.run('news','custom',1,now - 10,now + 1800,'Now');
    add.run('news','provider',2,now - 90000,now - 88000,'Expired');
    add.run('news','provider',2,now - 7200,now - 3600,'Archive');
    add.run('news','provider',2,now - 3500,now - 1700,'Overlap');
    add.run('news','provider',2,now - 30,now + 1800,'Wrong');
    epgDb.prepare("INSERT INTO epg_programs(channel_id,source_type,source_id,start,stop,title) VALUES ('news','provider',2,?,?,'Unverified')")
      .run(now - 12000, now - 10000);
    const channel = { epg_id: 'news', manual_epg_id: 'news', provider_channel_id: 19, remote_stream_id: 90, provider_id: 2, tv_archive: 1, tv_archive_duration: 1 };
    const requests = guideRequests([channel]);
    const titles = rows => Array.from(rows, row => row.title);
    const expected = ['Archive','Past','Now'];
    expect(titles(getEpgPrograms('news',100,{includePast:true, channel}))).toEqual(expected);
    expect(titles(getEpgPrograms('news',100,{includePast:true}))).toEqual(['Past','Now']);
    expect(titles(getEpgProgramsForChannels(requests,0,now + 2000).get('news'))).toEqual(expected);
    expect(titles(getEpgProgramsForChannels(requests,0,now + 2000,1).get('news'))).toEqual(['Archive']);
    expect(getProgramsScheduleForChannels(0,now + 2000,new Map())).toEqual({json_data:'{}'});
    expect(getProgramsScheduleForChannels(0,now + 2000,new Set(['other']))).toEqual({json_data:'{}'});
    expect(titles(getEpgProgramsPage(selectEpgChannels(requests).get('news'),0,now + 2000,2,1))).toEqual(['Past','Now']);
    expect(titles(JSON.parse(getProgramsScheduleForChannels(0,now + 2000,requests).json_data).news)).toEqual(expected);
    expect(JSON.parse(getProgramsNow().json_data).news.title).toBe('Now');
    let xml = '';
    for await (const chunk of getEpgXmlForChannels(requests)) xml += chunk;
    expect(xml).toContain('<title>Archive</title>');
    expect(xml).not.toMatch(/Wrong|Expired|Overlap|Unverified/);
  });

  it('isolates same-provider catch-up by channel, including archive-only guides and legacy collisions', async () => {
    const now = Math.floor(Date.now() / 1000);
    const channels = [10, 11].map(id => ({
      id, provider_id: 2, provider_channel_id: id, remote_stream_id: id + 100, name: 'Regional ' + id,
      manual_epg_id: 'regional', epg_id: 'regional', tv_archive: 1, tv_archive_duration: 1
    }));
    for (const channel of channels) {
      db.prepare('INSERT INTO provider_channels (id,provider_id,remote_stream_id,name) VALUES (?,2,?,?)')
        .run(channel.id,channel.remote_stream_id,channel.name);
      db.prepare("INSERT INTO epg_channel_mappings (provider_channel_id,epg_channel_id) VALUES (?,'regional')").run(channel.id);
      epgDb.prepare(`INSERT INTO epg_archive_programs
        (provider_id,provider_channel_id,remote_stream_id,channel_id,start,stop,title) VALUES (2,?,?,'regional',?,?,?)`)
        .run(channel.id,channel.remote_stream_id,now-7200,now-3600,channel.name);
    }
    const xml = async rows => {
      let result = '';
      for await (const chunk of getEpgXmlForChannels(guideRequests(rows))) result += chunk;
      return result;
    };
    expect(await xml([channels[0]])).toContain('<title>Regional 10</title>');
    expect(await xml([channels[0]])).not.toContain('Regional 11');
    expect(await xml([{...channels[0],remote_stream_id:999}])).not.toContain('Regional 10');
    epgDb.exec("INSERT INTO epg_channels(id,name,source_type,source_id) VALUES ('regional','Guide','provider',2)");
    const add = epgDb.prepare(`INSERT INTO epg_programs
      (channel_id,source_type,source_id,start,stop,title,guide_verified) VALUES ('regional','provider',2,?,?,?,?)`);
    add.run(now-7200,now-3600,'Ambiguous legacy',0);
    add.run(now-3600,now-1800,'Verified guide',1);
    add.run(now-60,now+600,'Current guide',0);
    const scoped = getEpgProgramsForChannels(guideRequests(channels,true),0,now+700);
    for (const channel of channels) {
      expect(scoped.get(channel.id).map(row => row.title)).toEqual([channel.name,'Verified guide','Current guide']);
    }
    expect(await xml([channels[1]])).toContain('<title>Regional 11</title>');
    expect(await xml(channels)).not.toMatch(/Regional 10|Regional 11|Ambiguous legacy/);
    expect(await xml(channels)).toContain('<title>Verified guide</title>');
    db.prepare('DELETE FROM epg_channel_mappings WHERE provider_channel_id = 11').run();
    expect(await xml([channels[0]])).toContain('<title>Regional 10</title>');
    expect(await xml([channels[0]])).not.toContain('Ambiguous legacy');
    epgDb.prepare('DELETE FROM epg_archive_programs').run();
    db.prepare('DELETE FROM provider_channels WHERE id = 11').run();
    const remaining = await xml([channels[0]]);
    expect(remaining).not.toContain('Ambiguous legacy');
    expect(remaining).toContain('<title>Verified guide</title>');
    expect(remaining).toContain('<title>Current guide</title>');
    expect(epgDb.prepare("SELECT 1 FROM epg_programs WHERE title = 'Ambiguous legacy'").get()).toBeDefined();
  });

  it('should correctly parse pretty-printed channels from EPG stream', async () => {
    const xmlContent = `<?xml version="1.0" encoding="UTF-8"?>
<tv generator-info-name="TestGenerator">
  <channel id="test.channel.1">
    <display-name>Test Channel 1</display-name>
    <icon src="http://example.com/logo1.png" />
  </channel>
  <channel id="test.channel.2">
    <display-name lang="en">Test Channel 2</display-name>
  </channel>
  <channel id="test.channel.3">
    <display-name>Test Channel 3</display-name>
    <icon src="http://example.com/logo3.png" />
  </channel>
  <programme start="20231026000000 +0000" stop="20231026010000 +0000" channel="test.channel.1">
    <title>Test Program</title>
  </programme>
</tv>`;

    // Mock response stream
    const stream = Readable.from([xmlContent]);
    fetchSafe.mockResolvedValue({
        ok: true,
        body: stream
    });

    await importEpgFromUrl('http://mock.url/epg.xml', 'custom', 1);

    const channels = await loadAllEpgChannels();

    expect(channels).toHaveLength(3);
    // Sort by ID to ensure order for assertion (loadAllEpgChannels sorts by name, which is Test Channel 1, 2, 3)
    // Actually loadAllEpgChannels sorts by name ASC.

    expect(channels[0]).toMatchObject({
      id: 'test.channel.1',
      name: 'Test Channel 1',
      logo: 'http://example.com/logo1.png',
      source_type: 'custom'
    });

    expect(channels[1]).toMatchObject({
      id: 'test.channel.2',
      name: 'Test Channel 2',
      logo: null,
      source_type: 'custom'
    });

    expect(channels[2]).toMatchObject({
      id: 'test.channel.3',
      name: 'Test Channel 3',
      logo: 'http://example.com/logo3.png',
      source_type: 'custom'
    });
  });

  it('should correctly parse minified channels from EPG stream', async () => {
    const xmlContentMinified = `<?xml version="1.0" encoding="UTF-8"?><tv><channel id="test.channel.m1"><display-name>Minified 1</display-name></channel><channel id="test.channel.m2"><display-name>Minified 2</display-name><icon src="http://example.com/m2.png" /></channel></tv>`;

    // Mock response stream
    const stream = Readable.from([xmlContentMinified]);
    fetchSafe.mockResolvedValue({
        ok: true,
        body: stream
    });

    await importEpgFromUrl('http://mock.url/minified.xml', 'custom', 2);

    const channels = await loadAllEpgChannels();

    expect(channels).toHaveLength(2);

    expect(channels[0]).toMatchObject({
      id: 'test.channel.m1',
      name: 'Minified 1',
      logo: null,
      source_type: 'custom'
    });

    expect(channels[1]).toMatchObject({
      id: 'test.channel.m2',
      name: 'Minified 2',
      logo: 'http://example.com/m2.png',
      source_type: 'custom'
    });
  });
});
