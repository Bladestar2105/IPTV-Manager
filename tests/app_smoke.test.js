import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = process.cwd();

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

describe('application wiring smoke checks', () => {
  it('keeps all route modules mounted in the Express app', () => {
    const appSource = readRepoFile('src/app.js');

    [
      "app.use('/api', authRoutes)",
      "app.use('/api', userRoutes)",
      "app.use('/api', providerRoutes)",
      "app.use('/api', channelRoutes)",
      "app.use('/api', epgRoutes)",
      "app.use('/api', backupRoutes)",
      "app.use('/api', systemRoutes)",
      "app.use('/api/shares', shareRoutes)",
      "app.use('/api/proxy', proxyRoutes)",
      "app.use('/api/ai', aiRoutes)",
      "app.use('/', streamRoutes)",
      "app.use('/', xtreamRoutes)",
      "app.use('/', stalkerRoutes)",
      "app.use('/hdhr', hdhrRoutes)",
      'app.use(errorHandler)',
    ].forEach((expected) => {
      expect(appSource).toContain(expected);
    });
  });

  it('keeps production-facing middleware guardrails enabled', () => {
    const appSource = readRepoFile('src/app.js');

    expect(appSource).toContain('app.use(securityHeaders)');
    expect(appSource).toContain("express.json({ limit: '1mb' })");
    expect(appSource).toContain('process.env.ALLOWED_ORIGINS');
    expect(appSource).toContain('redactUrl(req.originalUrl || req.url)');
    expect(appSource).toContain("app.use('/api', (req, res, next) =>");
    expect(appSource).toContain('return apiLimiter(req, res, next)');
    expect(appSource.indexOf('req.clientResource = await resolveClientResource(req)'))
      .toBeLessThan(appSource.indexOf("app.use('/api', (req, res, next) =>"));
    expect(appSource).toContain("app.use('/player_api.php', apiLimiter)");
    expect(appSource).toContain('app.use(ipBlocker)');
  });

  it('keeps public compatibility endpoints registered outside the admin API', () => {
    const xtreamRoutes = readRepoFile('src/routes/xtream.js');
    const streamRoutes = readRepoFile('src/routes/streams.js');
    const hdhrRoutes = readRepoFile('src/routes/hdhr.js');
    const stalkerRoutes = readRepoFile('src/routes/stalker.js');

    expect(xtreamRoutes).toContain("router.get('/player_api.php'");
    expect(xtreamRoutes).toContain("router.get('/xmltv.php'");
    expect(xtreamRoutes).toContain("router.get('/api/player/playlist'");
    expect(streamRoutes).toContain("'/live/:username/:password/:stream_id.ts'");
    expect(streamRoutes).toContain("router.get('/movie/:username/:password/:stream_id.:ext'");
    expect(streamRoutes).toContain("'/live/token/auth/:stream_id.ts'");
    expect(streamRoutes).toContain("'Cross-Origin-Resource-Policy', 'cross-origin'");
    expect(hdhrRoutes).toContain("router.get(['/:token/discover.json'");
    expect(hdhrRoutes).toContain("router.get('/:token/auto/v:channelId'");
    expect(stalkerRoutes).toContain("'/server/load.php'");
    expect(stalkerRoutes).toContain("'/portal.php'");
  });

  it('ships the identified Web UI vendor assets in the Docker image', () => {
    const bootstrapPath = path.join(root, 'public/vendor/bootstrap.bundle.min.js');
    const sortablePath = path.join(root, 'public/vendor/sortable.min.js');
    const indexHtml = readRepoFile('public/index.html');
    const playerHtml = readRepoFile('public/player.html');

    expect(fs.existsSync(bootstrapPath)).toBe(true);
    expect(fs.existsSync(sortablePath)).toBe(true);
    expect(fs.readFileSync(bootstrapPath, 'utf8')).toContain('Bootstrap v5.3.8');
    expect(fs.readFileSync(sortablePath, 'utf8')).toContain('Sortable 1.15.6');
    expect(indexHtml).toContain('vendor/bootstrap.bundle.min.js');
    expect(indexHtml).toContain('vendor/sortable.min.js');
    expect(playerHtml).toContain('vendor/bootstrap.bundle.min.js');
    expect(readRepoFile('Dockerfile')).toContain('COPY public ./public');
  });

  it.each(['package.yml', 'container-retention.yml'])('pins every action in %s to a full commit', file => {
    const actions = readRepoFile(`.github/workflows/${file}`).matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm);
    const refs = Array.from(actions, match => match[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(ref).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
  });

  it('blocks Docker and release jobs until validation succeeds', () => {
    const workflow = readRepoFile('.github/workflows/package.yml');

    expect(workflow).toMatch(/build-docker:\n\s+needs: validate/);
    expect(workflow).toMatch(/release-package:\n\s+needs:\n\s+- validate\n\s+- build-docker/);
    expect(workflow).toMatch(/name: Push verified Docker image\n\s+if: github.event_name != 'pull_request'/);
  });

  it('tests with the Ubuntu FFmpeg package before publishing', () => {
    const workflow = readRepoFile('.github/workflows/package.yml');
    const validate = workflow.slice(workflow.indexOf('  validate:'), workflow.indexOf('  build-docker:'));
    expect(validate).toContain('FFMPEG_BIN: /usr/bin/ffmpeg');
    expect(validate).toContain('FFPROBE_BIN: /usr/bin/ffprobe');
    expect(validate).toMatch(/apt-get install [^\n]*\bffmpeg\b[\s\S]*npm ci/);
    expect(validate).toMatch(/npm ci[\s\S]*run: node scripts\/playwright_audio_smoke\.mjs --live-smoke/);
  });

  it('uses the Alpine FFmpeg package before installing production npm dependencies', () => {
    const dockerfile = readRepoFile('Dockerfile');

    expect(dockerfile).toMatch(/^RUN apk upgrade --no-cache && apk add --no-cache .*\bffmpeg\b/m);
    expect(dockerfile).toContain('ENV FFMPEG_BIN=/usr/bin/ffmpeg');
    expect(dockerfile.indexOf('ENV FFMPEG_BIN=/usr/bin/ffmpeg'))
      .toBeLessThan(dockerfile.indexOf('npm ci --omit=dev'));
  });

  it('starts the Docker runtime and sandbox check without npm', () => {
    const dockerfile = readRepoFile('Dockerfile');
    const workflow = readRepoFile('.github/workflows/package.yml');
    expect(dockerfile).toContain('CMD ["node", "src/server.js"]');
    expect(workflow).toContain('iptv-manager:runtime-check node scripts/check-ai-runtime.mjs');
  });

  it('ships language flag icons and plain option labels', () => {
    const index = readRepoFile('public/index.html');
    const selector = index.match(/<select id="language-selector"[^>]*>([\s\S]*?)<\/select>/u)?.[1];
    expect(selector).toBeDefined();
    expect(selector).not.toMatch(/\p{Regional_Indicator}/u);
    for (const country of ['gb', 'de', 'fr', 'gr']) {
      expect(selector).toContain(`data-flag="flags/${country}.svg"`);
      expect(readRepoFile(`public/flags/${country}.svg`)).toContain('<svg');
    }
  });
});
