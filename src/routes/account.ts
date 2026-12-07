import express, { type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import * as db from '../db';
import config from '../config';
import * as settings from '../services/settings';
import { requireAuth } from '../middleware/auth';
import { getLevel } from '../services/levels';
import type { User } from '../types';

const router = express.Router();

const MAX_AVATAR_BYTES = 1.5 * 1024 * 1024; // 1.5MB — stored as a row in our own DB, not an external bucket, so keep it small
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AVATAR_BYTES },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      cb(new Error('NOT_AN_IMAGE'));
      return;
    }
    cb(null, true);
  },
});

function flash(req: Request, type: 'success' | 'error', message: string): void {
  req.session.flash = { type, message };
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

function safe(fallbackPath: string, handler: Handler) {
  return async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error(`[account] ${req.method} ${req.path} failed:`, err);
      flash(req, 'error', 'Something went wrong on our end — please try again.');
      res.redirect(fallbackPath);
    }
  };
}

// multer's own middleware throws before our route handler ever runs,
// so file-too-large / wrong-type errors need to be caught right here
// or they fall through to the generic 500 page instead of a flash.
function handleAvatarUpload(req: Request, res: Response, next: () => void): void {
  avatarUpload.single('avatar')(req as any, res as any, (err: any) => {
    if (!err) {
      next();
      return;
    }
    if (err.code === 'LIMIT_FILE_SIZE') {
      flash(req, 'error', 'That image is over the 1.5MB limit — try a smaller one.');
    } else if (err.message === 'NOT_AN_IMAGE') {
      flash(req, 'error', 'Please upload an image file.');
    } else {
      console.error('[account] avatar upload failed:', err);
      flash(req, 'error', 'Could not upload that image — please try again.');
    }
    res.redirect('/my-profile');
  });
}

router.get('/my-coins', requireAuth, safe('/dashboard', async (req, res) => {
  const user = req.user as User;
  const s = settings.get();
  const referralCount = await db.countReferrals(user.id);
  const isPremium = user.plan === 'premium';
  res.render('my-coins', {
    title: 'My Coins',
    referralCount,
    deployCost: s.deployCostCoins,
    renewalCost: isPremium ? s.premiumRenewalCostCoins : s.renewalCostCoins,
    standardRenewalCost: s.renewalCostCoins,
    isPremium,
    renewalHours: s.renewalPeriodHours,
    referralBonus: s.referralBonusCoins,
  });
}));

router.get('/my-profile', requireAuth, safe('/dashboard', async (req, res) => {
  const user = req.user as User;
  const referralCount = await db.countReferrals(user.id);
  const deployStats = await db.getDeploymentStatsForUser(user.id);
  const level = getLevel({ activeDeployments: deployStats.active, referralCount });
  const referralLink = `${config.server.baseUrl}/register?ref=${user.referral_code}`;

  res.render('profile', {
    title: 'My Profile',
    referralCount,
    deployStats,
    level,
    referralLink,
    referralBonus: settings.get().referralBonusCoins,
    referralCoinsEarned: user.referral_coins_earned || 0,
  });
}));

router.post('/my-profile/username', requireAuth, safe('/my-profile', async (req, res) => {
  const user = req.user as User;
  const username = String(req.body.username || '').trim();
  if (!username) {
    flash(req, 'error', 'Enter a username.');
    return res.redirect('/my-profile');
  }
  try {
    await db.updateUsername(user.id, username);
    flash(req, 'success', 'Username updated.');
  } catch (err: any) {
    flash(req, 'error', err.message || 'Could not update your username.');
  }
  res.redirect('/my-profile');
}));

router.post('/my-profile/email-alerts', requireAuth, safe('/my-profile', async (req, res) => {
  const user = req.user as User;
  const on = req.body.email_alerts === 'on';
  await db.setEmailAlerts(user.id, on);
  flash(req, 'success', on ? 'Email alerts are on.' : 'Email alerts are off. You will still see everything in the bell, and account emails (like password resets) still send.');
  res.redirect('/my-profile#tab-alerts');
}));

router.post('/my-profile/password', requireAuth, safe('/my-profile', async (req, res) => {
  const user = req.user as User;
  const currentPassword = String(req.body.current_password || '');
  const newPassword = String(req.body.new_password || '');
  const confirmPassword = String(req.body.confirm_password || '');

  const match = await bcrypt.compare(currentPassword, user.password_hash);
  if (!match) {
    flash(req, 'error', 'Current password is incorrect.');
    return res.redirect('/my-profile');
  }
  if (newPassword.length < 8) {
    flash(req, 'error', 'New password must be at least 8 characters.');
    return res.redirect('/my-profile');
  }
  if (newPassword !== confirmPassword) {
    flash(req, 'error', 'New passwords do not match.');
    return res.redirect('/my-profile');
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  await db.updatePassword(user.id, passwordHash);
  flash(req, 'success', 'Password updated.');
  res.redirect('/my-profile');
}));

router.post('/my-profile/picture', requireAuth, handleAvatarUpload, safe('/my-profile', async (req, res) => {
  const user = req.user as User;
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) {
    flash(req, 'error', 'Choose an image first.');
    return res.redirect('/my-profile');
  }
  await db.setUserAvatar(user.id, file.buffer, file.mimetype);
  flash(req, 'success', 'Profile picture updated.');
  res.redirect('/my-profile');
}));

router.post('/my-profile/picture/delete', requireAuth, safe('/my-profile', async (req, res) => {
  const user = req.user as User;
  await db.deleteUserAvatar(user.id);
  flash(req, 'success', 'Profile picture removed.');
  res.redirect('/my-profile');
}));

// Public and unauthenticated on purpose, like any avatar URL (Gravatar,
// R2, etc.) — an <img> tag has no way to send the session cookie's
// worth of auth a page render would have, and there's nothing sensitive
// in a profile picture. This is the ONLY place image_data is read.
router.get('/avatar/:userId', safe('/dashboard', async (req, res) => {
  const userId = parseInt(req.params.userId, 10);
  const avatar = Number.isFinite(userId) ? await db.getUserAvatar(userId) : null;
  if (!avatar) {
    res.status(404).end();
    return;
  }
  res.set('Content-Type', avatar.mimeType);
  res.set('Cache-Control', 'private, max-age=86400');
  res.send(avatar.imageData);
}));

export default router;
