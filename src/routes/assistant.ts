import express, { type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import config from '../config';
import { requireAuth } from '../middleware/auth';
import { buildKnowledge, buildUserContext } from '../services/assistantKnowledge';
import type { User } from '../types';

const router = express.Router();

const ASSISTANT_API_URL = 'https://api.malvin.gleeze.com/api/ai/gemini';
const MAX_MESSAGE_LENGTH = 1000;
const MAX_HISTORY_MESSAGES = 4;
const MAX_HISTORY_TURN_CHARS = 250;
// The whole prompt travels in a GET query string, and proxies start
// rejecting URLs somewhere around 8KB once percent-encoding inflates it.
// This cap keeps the encoded URL comfortably under that.
const MAX_PROMPT_CHARS = 4800;

const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
});

// The underlying API takes one flat "prompt" string with no concept of
// conversation turns, so knowledge + recent history get folded into the
// prompt text itself. If it's too long, the oldest history goes first;
// the knowledge and the user's actual question are never trimmed.
function buildPrompt(knowledge: string, history: Array<{ role: string; content: string }>, message: string): string {
  const turns = history
    .slice(-MAX_HISTORY_MESSAGES)
    .filter((t) => t && typeof t.content === 'string')
    .map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content.slice(0, MAX_HISTORY_TURN_CHARS)}`);

  const tail = `User: ${message}\nAssistant:`;
  while (turns.length && (knowledge.length + turns.join('\n').length + tail.length + 2) > MAX_PROMPT_CHARS) {
    turns.shift();
  }
  return [knowledge, ...turns, tail].join('\n');
}

router.post('/api/assistant/chat', requireAuth, chatLimiter, async (req: Request, res: Response) => {
  const user = req.user as User;
  const message = String(req.body.message || '').trim();
  const history = Array.isArray(req.body.history) ? req.body.history : [];

  if (!message) {
    return res.status(400).json({ success: false, error: 'Message is empty.' });
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return res.status(400).json({ success: false, error: `Keep it under ${MAX_MESSAGE_LENGTH} characters.` });
  }
  if (!config.assistant.apiKey) {
    return res.status(503).json({ success: false, error: "The assistant isn't set up yet — ask an admin to add an API key." });
  }

  const [siteKnowledge, userContext] = await Promise.all([
    buildKnowledge(config.branding.siteName),
    buildUserContext(user),
  ]);
  const knowledge = userContext ? `${siteKnowledge}\n${userContext}` : siteKnowledge;
  const prompt = buildPrompt(knowledge, history, message);
  const url = `${ASSISTANT_API_URL}?prompt=${encodeURIComponent(prompt)}&apikey=${encodeURIComponent(config.assistant.apiKey)}`;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    const apiRes = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);

    if (!apiRes.ok) {
      console.error(`[assistant] upstream ${apiRes.status} for user ${user.id}`);
      return res.status(502).json({ success: false, error: "The assistant is having trouble right now — try again shortly." });
    }

    const data: any = await apiRes.json();
    if (!data || data.status !== true || !data.data || typeof data.data.text !== 'string') {
      console.error('[assistant] unexpected upstream response shape:', data);
      return res.status(502).json({ success: false, error: "Didn't get a usable reply — try again." });
    }

    res.json({ success: true, response: data.data.text });
  } catch (err) {
    console.error('[assistant] request failed:', err);
    res.status(502).json({ success: false, error: "Couldn't reach the assistant — try again in a moment." });
  }
});

export default router;
