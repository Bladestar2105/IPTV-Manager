import express from 'express';
import * as streamController from '../controllers/streamController.js';
import { startCompatibility, compatibilityResource } from '../controllers/liveCompatibilityController.js';
import { sameOrigin } from '../services/playerDeviceService.js';

const router = express.Router();

router.post('/api/player/compatibility', sameOrigin, startCompatibility);
router.post('/player/compatibility/:id/stop', sameOrigin, compatibilityResource);
router.get('/player/compatibility/:id/:file', compatibilityResource);

router.use((req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});

router.get('/live/mpd/:username/:password/:stream_id/*mpdPath', streamController.proxyMpd);
router.get(['/live/:username/:password/:stream_id.ts', '/live/:username/:password/:stream_id.m3u8', '/live/:username/:password/:stream_id.mp4', '/live/:username/:password/:stream_id.mp3', '/live/:username/:password/:stream_id.aac'], streamController.proxyLive);
router.get(['/live/segment/:username/:password/seg.ts', '/live/segment/:username/:password/seg.key'], streamController.proxySegment);
router.get('/movie/:username/:password/:stream_id.:ext', streamController.proxyMovie);
router.get('/series/:username/:password/:episode_id.:ext', streamController.proxySeries);
router.get(['/timeshift/:username/:password/:duration/:start/:stream_id.ts', '/timeshift/:username/:password/:duration/:start/:stream_id.m3u8', '/timeshift/:username/:password/:duration/:start/:stream_id.mp4'], streamController.proxyTimeshift);

// Token auth routes for web player
router.get('/live/mpd/token/auth/:stream_id/*mpdPath', streamController.proxyMpd);
router.get(['/live/token/auth/:stream_id.ts', '/live/token/auth/:stream_id.m3u8', '/live/token/auth/:stream_id.mp4', '/live/token/auth/:stream_id.mp3', '/live/token/auth/:stream_id.aac'], streamController.proxyLive);
router.get('/movie/token/auth/:stream_id.:ext', streamController.proxyMovie);
router.get('/series/token/auth/:episode_id.:ext', streamController.proxySeries);
router.get(['/timeshift/token/auth/:duration/:start/:stream_id.ts', '/timeshift/token/auth/:duration/:start/:stream_id.m3u8', '/timeshift/token/auth/:duration/:start/:stream_id.mp4'], streamController.proxyTimeshift);

export default router;
