import express, { type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import config from '../config';
import * as db from '../db';
import { requireAuth } from '../middleware/auth';
import type { User } from '../types';

const router = express.Router();

const MAX_MESSAGE_LENGTH = 500;

// ── Shared photos / videos / voice notes ─────────────────────────────────────
// Files go on disk next to the database (the Railway Volume), not inside it:
// the database is held in memory, and media would bloat it fast.
// What a file really is is decided from its first bytes, never from the name
// or content-type the browser claims — so a renamed HTML/SVG/EXE can't get in,
// and every stored file gets a fixed extension we chose.
const MEDIA_DIR = path.join(path.dirname(path.resolve(config.database.path)), 'uploads', 'community');
const MAX_BYTES = { image: 8 * 1024 * 1024, video: 25 * 1024 * 1024, audio: 10 * 1024 * 1024 };

interface Sniffed { kind: 'image' | 'video' | 'audio'; ext: string }

export function sniff(b: Buffer): Sniffed | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: 'image', ext: 'jpg' };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: 'image', ext: 'png' };
  if (b.subarray(0, 4).toString('latin1') === 'GIF8') return { kind: 'image', ext: 'gif' };
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return { kind: 'image', ext: 'webp' };
  if (b.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = b.subarray(8, 12).toString('latin1');
    if (brand === 'M4A ' || brand === 'M4B ') return { kind: 'audio', ext: 'm4a' };
    if (/^(heic|heix|mif1|avif)/.test(brand)) return null; // photos some phones save: not displayable everywhere
    return { kind: 'video', ext: 'mp4' }; // mp4 / mov / 3gp family
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { kind: 'video', ext: 'webm' }; // also voice notes recorded in webm
  if (b.subarray(0, 4).toString('latin1') === 'OggS') return { kind: 'audio', ext: 'ogg' };
  if (b.subarray(0, 3).toString('latin1') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return { kind: 'audio', ext: 'mp3' };
  return null;
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES.video, files: 1, fields: 10 } });

const MEDIA_NAME_RE = /^[a-f0-9]{24}\.(jpg|png|gif|webp|mp4|webm|mp3|ogg|m4a)$/;

async function removeMediaFile(name: string | null | undefined): Promise<void> {
  if (!name || !MEDIA_NAME_RE.test(name)) return;
  await fs.promises.unlink(path.join(MEDIA_DIR, name)).catch(() => {});
}
const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const DUPLICATE_WINDOW_MS = 15 * 1000;

// Online presence is a rolling 5-minute window, not history, so it lives in
// memory. A restart wipes it, but it refills within seconds as open chat
// pages poll.
const activeUsers = new Map<number, number>(); // userId -> last seen

function trackActiveUser(userId: number): number {
  const now = Date.now();
  activeUsers.set(userId, now);
  for (const [id, seen] of activeUsers) {
    if (now - seen > ONLINE_WINDOW_MS) activeUsers.delete(id);
  }
  return activeUsers.size;
}

// Per user (many mobile users share one IP): 5 messages per 10 seconds.
// Admins are exempt.
const postLimiter = rateLimit({
  windowMs: 10 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `u:${(req.user as User | undefined)?.id ?? req.ip}`,
  skip: (req) => Boolean((req.user as User | undefined)?.is_admin),
  handler: (_req, res) => {
    res.status(429).json({ error: "You're sending messages too fast. Wait a few seconds." });
  },
});

router.use('/community', requireAuth);

router.get('/community', async (req: Request, res: Response) => {
  const messages = await db.listCommunityMessages(100);
  const onlineCount = trackActiveUser((req.user as User).id);
  res.render('community', { title: 'Community', messages, onlineCount });
});

// @-suggestions while typing a tag
router.get('/community/users', async (req: Request, res: Response) => {
  try {
    res.json({ users: await db.searchUsernames(String(req.query.q || '')) });
  } catch (err) {
    console.error('[community] user search failed:', err);
    res.json({ users: [] });
  }
});

// Shared files (login required, like the rest of /community)
router.get('/community/media/:name', (req: Request, res: Response) => {
  const name = req.params.name;
  if (!MEDIA_NAME_RE.test(name)) return res.status(404).end();
  res.sendFile(path.join(MEDIA_DIR, name), {
    dotfiles: 'deny',
    headers: {
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=86400',
    },
  }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

// Polling endpoint. Returns the latest messages so the page can add new
// ones, update edited ones and drop deleted ones.
router.get('/community/messages', async (req: Request, res: Response) => {
  try {
    const messages = await db.listCommunityMessages(100);
    const onlineCount = trackActiveUser((req.user as User).id);
    res.json({ messages, onlineCount });
  } catch (err) {
    console.error('[community] fetch failed:', err);
    res.status(500).json({ error: 'Could not load messages.' });
  }
});

function readBody(req: Request): string {
  return String(req.body.body || '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

router.post('/community/messages', postLimiter, (req: Request, res: Response, next) => {
  upload.single('media')(req, res, (err: any) => {
    if (err) {
      return res.status(400).json({
        error: err.code === 'LIMIT_FILE_SIZE' ? 'That file is too big (videos up to 25MB, photos 8MB, audio 10MB).' : 'Could not read that file.',
      });
    }
    next();
  });
}, async (req: Request, res: Response) => {
  const user = req.user as User;
  const body = readBody(req);
  const file = (req as any).file as { buffer: Buffer } | undefined;

  if (!body && !file) {
    return res.status(400).json({ error: 'Message is empty.' });
  }
  if (body.length > MAX_MESSAGE_LENGTH) {
    return res.status(400).json({ error: `Keep it under ${MAX_MESSAGE_LENGTH} characters.` });
  }

  let saved: string | null = null;
  try {
    let media: { name: string; type: string } | null = null;
    if (file) {
      const kind = sniff(file.buffer);
      if (!kind) {
        return res.status(400).json({ error: 'That file type is not supported. Send a photo (JPG, PNG, GIF, WebP), a video (MP4, WebM) or audio (MP3, M4A, OGG).' });
      }
      if (file.buffer.length > MAX_BYTES[kind.kind]) {
        return res.status(400).json({ error: `That ${kind.kind} is too large (max ${Math.round(MAX_BYTES[kind.kind] / 1024 / 1024)}MB).` });
      }
      await fs.promises.mkdir(MEDIA_DIR, { recursive: true });
      const name = `${crypto.randomBytes(12).toString('hex')}.${kind.ext}`;
      await fs.promises.writeFile(path.join(MEDIA_DIR, name), file.buffer);
      saved = name;
      media = { name, type: kind.kind };
    }

    let replyToId: number | null = null;
    const wanted = parseInt(String(req.body.reply_to || ''), 10);
    if (Number.isFinite(wanted) && (await db.getCommunityMessage(wanted))) {
      replyToId = wanted;
    }
    // Double-tap / double-submit guard: the same text from the same person
    // within a few seconds is almost always an accident, so hand back the
    // message that already exists instead of posting it twice.
    if (!media) {
      const last = await db.getLastCommunityMessageByUser(user.id);
      if (last && last.body === body && !last.media_name && Date.now() - Number(last.created_at) < DUPLICATE_WINDOW_MS) {
        return res.json({ message: last });
      }
    }
    const message = await db.postCommunityMessage(user.id, body, replyToId, media);
    saved = null; // the message now owns the file
    res.json({ message });
  } catch (err) {
    console.error('[community] post failed:', err);
    await removeMediaFile(saved);
    res.status(500).json({ error: 'Could not send that — please try again.' });
  }
});

router.post('/community/messages/:id/edit', postLimiter, async (req: Request, res: Response) => {
  const user = req.user as User;
  const id = parseInt(req.params.id, 10);
  const body = readBody(req);

  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid message.' });
  if (!body) return res.status(400).json({ error: 'Message is empty.' });
  if (body.length > MAX_MESSAGE_LENGTH) {
    return res.status(400).json({ error: `Keep it under ${MAX_MESSAGE_LENGTH} characters.` });
  }

  try {
    const existing = await db.getCommunityMessage(id);
    if (!existing) return res.status(404).json({ error: 'Message not found.' });
    // Own messages only, admins included.
    if (existing.user_id !== user.id) {
      return res.status(403).json({ error: 'You can only edit your own messages.' });
    }
    const message = await db.editCommunityMessage(id, body);
    res.json({ message });
  } catch (err) {
    console.error('[community] edit failed:', err);
    res.status(500).json({ error: 'Could not edit that — please try again.' });
  }
});

router.post('/community/messages/:id/delete', async (req: Request, res: Response) => {
  const user = req.user as User;
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ error: 'Invalid message.' });
  }

  try {
    const existing = await db.getCommunityMessage(id);
    if (!existing) return res.status(404).json({ error: 'Message not found.' });
    if (existing.user_id !== user.id && !user.is_admin) {
      return res.status(403).json({ error: 'You can only delete your own messages.' });
    }
    await db.deleteCommunityMessage(id);
    await removeMediaFile(existing.media_name);
    res.json({ ok: true });
  } catch (err) {
    console.error('[community] delete failed:', err);
    res.status(500).json({ error: 'Could not delete that — please try again.' });
  }
});

export default router;
