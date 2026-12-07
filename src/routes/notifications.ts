// Powers the notification bell in the sidebar. Read-only: no new table,
// no write endpoints even — read/unread state is tracked client-side in
// localStorage (see public/js/notifications.js), so there's nothing to
// mark-as-read on the server. See services/notifications.ts for how the
// feed itself is built.

import express, { type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth';
import * as notifications from '../services/notifications';
import type { User } from '../types';

const router = express.Router();

router.get('/api/notifications', requireAuth, async (req: Request, res: Response) => {
  const user = req.user as User;
  try {
    const items = await notifications.getFeedForUser(user);
    res.json({ items });
  } catch (err) {
    console.error('[notifications] failed to build feed:', err);
    res.status(500).json({ items: [], error: 'Could not load notifications.' });
  }
});

export default router;
