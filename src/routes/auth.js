import express from 'express';
import * as authController from '../controllers/authController.js';
import { authenticateToken } from '../middleware/auth.js';
import { authLimiter } from '../middleware/security.js';
import { deviceRequest } from '../services/playerDeviceService.js';
import * as devices from '../controllers/playerDeviceController.js';

const router = express.Router();

router.post('/login', authLimiter, authController.login);
router.get('/verify-token', authenticateToken, authController.verifyToken);

router.post('/auth/otp/generate', authenticateToken, authController.generateOtp);
router.post('/auth/otp/verify', authenticateToken, authController.verifyOtp);
router.post('/auth/otp/disable', authenticateToken, authController.disableOtp);

router.post('/change-password', authLimiter, authenticateToken, authController.changePassword);
router.post('/player/token', authenticateToken, authController.createPlayerToken);

const manager = [deviceRequest, (req, res, next) => {
  if (!/^Bearer \S+$/i.test(req.get('Authorization') || '')) return res.sendStatus(401);
  authenticateToken(req, res, () => {
    if (req.user.is_admin) return res.status(403).json({ error: 'player_user_required' });
    next();
  });
}];
const approval = [manager, authLimiter, (req, res, next) => {
  if (req.user.otp_enabled && !req.user.otp_authenticated) return res.status(401).json({ error: 'otp_required' });
  next();
}];
router.post('/player/login', deviceRequest, authLimiter, devices.deviceOptions, authController.loginPlayer);
router.get('/player/session', deviceRequest, devices.playerSession);
router.post('/player/logout', deviceRequest, devices.logoutDevice);
router.post('/player/pair', deviceRequest, authLimiter, devices.deviceOptions, devices.pairDevice);
router.post('/player/poll', deviceRequest, devices.pollPairing);
router.post('/player/cancel', deviceRequest, devices.cancelPairing);
router.post('/player/verify', approval, devices.verifyPairing);
router.post('/player/approve', approval, devices.approvePairing);
router.get('/player/devices', manager, devices.listDevices);
router.post('/player/revoke', manager, devices.revokeDevice);

export default router;
