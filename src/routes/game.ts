// "Play & Earn" — a car-dodging race. Reach the finish line to win JC.
//
// The browser runs the game, so it can't be trusted to say "I won". What
// keeps it fair instead:
//   - every race starts with a server-issued single-use token;
//   - the server times the race itself and rejects a finish faster than
//     the race can honestly be driven (config.game.minSeconds);
//   - rewards are tiny and capped per rolling 24h;
//   - starts are rate-limited per user.

import express, { type Request, type Response } from 'express';
import crypto from 'crypto';
import * as db from '../db';
import config from '../config';
import { requireAuth } from '../middleware/auth';
import type { User } from '../types';

const router = express.Router();
const DAY_MS = 24 * 3600_000;
const MAX_RACE_MS = 20 * 60_000;

function maskName(name: string): string {
  return name.length <= 3 ? `${name}***` : `${name.slice(0, 3)}***`;
}

router.get('/game', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = req.user as User;
    const g = config.game;
    const [paidToday, best, board] = await Promise.all([
      db.countPaidGameWinsSince(user.id, Date.now() - DAY_MS),
      db.getBestGameTime(user.id),
      db.gameLeaderboard(Date.now() - 7 * DAY_MS, 5),
    ]);
    res.render('game', {
      title: 'Play & Earn',
      cfg: g,
      paidToday,
      bestMs: best,
      leaderboard: board.map((r) => ({ ...r, name: r.userId === user.id ? 'You' : maskName(r.name) })),
    });
  } catch (err) {
    console.error('[game] page failed:', err);
    res.status(500).render('500', { title: 'Something went wrong' });
  }
});

router.post('/api/game/start', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = req.user as User;
    const g = config.game;
    const wait = g.startCooldownSec * 1000 - (Date.now() - (await db.getLastGameStart(user.id)));
    if (wait > 0) return res.status(429).json({ error: `Catch your breath — next race in ${Math.ceil(wait / 1000)}s.` });

    const token = crypto.randomBytes(16).toString('hex');
    await db.createGameRun(user.id, token);
    const paidToday = await db.countPaidGameWinsSince(user.id, Date.now() - DAY_MS);
    res.json({ token, rewardable: paidToday < g.dailyWinCap, winCoins: g.winCoins, paidToday, cap: g.dailyWinCap });
  } catch (err) {
    console.error('[game] start failed:', err);
    res.status(500).json({ error: 'Could not start a race — try again.' });
  }
});

router.post('/api/game/finish', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = req.user as User;
    const g = config.game;
    const token = String(req.body.token || '');
    const claimsWin = req.body.won === true;

    const run = await db.closeGameRun(token, user.id); // single use
    if (!run) return res.status(400).json({ error: 'That race is already over.' });
    if (!claimsWin) return res.json({ won: false });

    const elapsed = Date.now() - Number(run.started_at);
    if (elapsed < g.minSeconds * 1000 || elapsed > MAX_RACE_MS) {
      console.warn(`[game] rejected finish for user ${user.id}: ${elapsed}ms`);
      return res.json({ won: false, rejected: true, error: 'That finish was not accepted.' });
    }

    const paidToday = await db.countPaidGameWinsSince(user.id, Date.now() - DAY_MS);
    const reward = paidToday < g.dailyWinCap ? g.winCoins : 0;
    await db.recordGameWin(run.id, elapsed, reward);
    let balance = user.coins;
    if (reward > 0) balance = (await db.addCoins(user.id, reward)).coins;

    res.json({
      won: true,
      reward,
      balance,
      timeMs: elapsed,
      paidToday: paidToday + (reward > 0 ? 1 : 0),
      cap: g.dailyWinCap,
      capReached: reward === 0,
    });
  } catch (err) {
    console.error('[game] finish failed:', err);
    res.status(500).json({ error: 'Could not record that race.' });
  }
});

export default router;
