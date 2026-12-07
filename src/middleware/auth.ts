import type { Request, Response, NextFunction } from 'express';
import * as db from '../db';

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.session.userId) {
    res.redirect('/login');
    return;
  }
  let user;
  try {
    user = await db.getUserById(req.session.userId);
  } catch (err) {
    next(err);
    return;
  }
  if (!user) {
    req.session.destroy(() => {});
    res.redirect('/login');
    return;
  }
  if (user.is_banned) {
    req.session.destroy(() => {});
    res.redirect('/login?banned=1');
    return;
  }
  req.user = user;
  res.locals.user = user;
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user || !req.user.is_admin) {
    res.status(404).render('404', { title: 'Not found' });
    return;
  }
  next();
}
