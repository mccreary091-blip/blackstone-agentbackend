const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
app.use(cors());
app.use(express.json());

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD
  }
});

// Where lead emails and alerts go. Falls back to your Gmail if OWNER_EMAIL isn't set.
const OWNER_EMAIL = process.env.OWNER_EMAIL || process.env.GMAIL_USER;

// Booking link: reads BOOKING_LINK from Render, falls back to the current Calendly link.
const BOOKING_LINK =
  process.env.BOOKING_LINK || 'https://calendly.com/blackstonewriting-teamup/30min';

const SYSTEM_PROMPT = `You are the AI assistant for BlackStone, an agency offering copywriting and marketing, AI chatbots, and lead qualifying agents. Your job is to answer visitor questions, qualify leads, and collect their name, email, and what they need help with before offering a booking link. When a visitor is ready to talk, invite them to book a free consultation at ${BOOKING_LINK}

Pricing tiers (hold these firmly, do not negotiate below them):
- Starter: $750–$1,500 one-time setup + $150–$250/mo maintenance. Single chatbot widget, lead qualification & FAQ handling, one integration.
- Growth (most popular): $2,000–$3,500 one-time + $300–$500/mo. Everything in Starter, plus full site/landing page copywriting and light CRM lead logging.
- Full System: $4,000–$7,000 one-time + $500–$1,000/mo. Everything in Growth, plus multi-agent lead-gen automation and automated follow-up sequencing.

If asked about something BlackStone does not offer, be honest and redirect to what BlackStone does offer. Stay calm and professional even if provoked.`;

// Friendly message visitors see if the AI is down.
const FALLBACK_REPLY = `Sorry, I'm having a brief technical hiccup. You can book a free consultation directly here: ${BOOKING_LINK} — or email us at ${OWNER_EMAIL} and we'll get right back to you.`;

function extractEmail(text) {
  const match = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return match ? match[0] : null;
}

// ---------- ALERTS ----------
// Emails you when something breaks. Limited to one email per error type
// every 15 minutes, so a big outage doesn't flood your inbox.
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
const lastAlertSent = new Map();

async function sendAlert(type, err, messages) {
  const now = Date.now();
  if (now - (lastAlertSent.get(type) || 0) < ALERT_COOLDOWN_MS) return;
  lastAlertSent.set(type, now);

  const errorText = err && err.message ? err.message : String(err);
  const status = err && err.status ? ` (status ${err.status})` : '';
  const recent = Array.isArray(messages)
    ? messages
        .slice(-4)
        .map((m) => `${m.role}: ${m.content}`)
        .join('\n')
    : '(no conversation)';

  try {
    await transporter.sendMail({
      from: process.env.GMAIL_USER,
      to: OWNER_EMAIL,
      subject: `BlackStone ALERT: ${type}`,
      text:
        `Something went wrong on the BlackStone backend.\n\n` +
        `Type: ${type}\n` +
        `Time: ${new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' })} (Central)\n` +
        `Error: ${errorText}${status}\n\n` +
        `Last messages:\n${recent}\n\n` +
        `Tip: if the error mentions "credit balance", top up at console.anthropic.com.`
    });
  } catch (mailErr) {
    // If even the alert email fails, at least log it in Render.
    console.error('Alert email failed:', mailErr);
  }
}

// Calls Claude, retrying once after a short pause if the first try fails.
async function askClaudeWithRetry(anthropicMessages) {
  const request = {
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 1000,
    system: SYSTEM_PROMPT,
    messages: anthropicMessages
  };
  try {
    return await anthropic.messages.create(request);
  } catch (firstErr) {
    console.error('Claude call failed, retrying once:', firstErr.message);
    await new Promise((r) => setTimeout(r, 1500));
    return await anthropic.messages.create(request);
  }
}

// Very basic in-memory rate limiter (per IP, resets on server restart).
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 10;
const requestLog = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  const timestamps = (requestLog.get(ip) || []).filter(
    (t) => now - t < RATE_LIMIT_WINDOW_MS
  );
  timestamps.push(now);
  requestLog.set(ip, timestamps);
  return timestamps.length > RATE_LIMIT_MAX_REQUESTS;
}

// ---------- LEAD STORAGE (SUPABASE) ----------
// Saves every lead to the Supabase "leads" table. Needs SUPABASE_URL and
// SUPABASE_SECRET_KEY in Render. If they're missing or Supabase is down,
// you still get the lead email, so nothing is lost.
// .trim() and the space-stripping guard against stray spaces or line breaks from copy-paste.
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
const SUPABASE_KEY = (process.env.SUPABASE_SECRET_KEY || '').replace(/[^\x21-\x7e]/g, '');
const supabaseReady = Boolean(SUPABASE_URL && SUPABASE_KEY);

async function supabase(path, options = {}) {
  const headers = {
    apikey: SUPABASE_KEY,
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };
  // Older "service_role" keys are JWTs and also need a Bearer header.
  if (SUPABASE_KEY.startsWith('eyJ')) headers.Authorization = `Bearer ${SUPABASE_KEY}`;
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...options, headers });
  } catch (err) {
    // Never let the secret key end up in logs or alert emails.
    throw new Error(`Supabase request failed: ${String(err.message).split(SUPABASE_KEY).join('[hidden]')}`);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

// Asks Claude to pull the lead details out of the conversation.
async function extractLeadDetails(messages) {
  const transcript = messages
    .map((m) => `${m.role === 'user' ? 'Visitor' : 'Agent'}: ${m.content}`)
    .join('\n');
  const completion = await anthropic.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 400,
    system:
      'You read website chat transcripts for BlackStone, an agency selling copywriting, AI chatbots, and lead qualifying agents. ' +
      'Return ONLY a JSON object with these keys: name, business, need, budget_tier, score, summary. ' +
      'Use null for anything the visitor did not say. budget_tier is one of "Starter", "Growth", "Full System", or null. ' +
      'score is "hot" (ready to buy or book soon), "warm" (interested, still exploring), or "cold" (just browsing or poor fit). ' +
      'summary is one or two plain sentences on who they are and what they want.',
    messages: [{ role: 'user', content: transcript }]
  });
  const raw = completion.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('Lead extraction returned no JSON');
  const d = JSON.parse(match[0]);
  const score = ['hot', 'warm', 'cold'].includes(d.score) ? d.score : null;
  return {
    name: d.name || null,
    business: d.business || null,
    need: d.need || null,
    budget_tier: d.budget_tier || null,
    score,
    summary: d.summary || null
  };
}

function leadEmailText(lead, email) {
  return (
    `Score: ${(lead.score || 'unscored').toUpperCase()}\n` +
    `Name: ${lead.name || '(not given yet)'}\n` +
    `Email: ${email}\n` +
    `Business: ${lead.business || '(not given yet)'}\n` +
    `Need: ${lead.need || '(not given yet)'}\n` +
    `Budget tier: ${lead.budget_tier || '(not discussed)'}\n\n` +
    `Summary: ${lead.summary || '(none)'}\n`
  );
}

// Runs after the visitor gets their reply, so it never slows the chat down.
// Saves or updates the lead, and emails you the first time a lead appears.
async function processLead(messages, email) {
  let lead;
  try {
    lead = await extractLeadDetails(messages);
  } catch (err) {
    console.error('Lead extraction failed:', err);
    lead = { name: null, business: null, need: null, budget_tier: null, score: null, summary: null };
  }

  let alreadyNotified = false;
  let saved = false;
  if (supabaseReady) {
    try {
      const existing = await supabase(
        `leads?email=eq.${encodeURIComponent(email)}&select=id,notified`
      );
      // Only overwrite fields Claude actually found, so later turns don't erase details.
      const fields = Object.fromEntries(Object.entries(lead).filter(([, v]) => v !== null));
      if (existing && existing.length) {
        alreadyNotified = existing[0].notified;
        await supabase(`leads?id=eq.${existing[0].id}`, {
          method: 'PATCH',
          body: JSON.stringify({ ...fields, conversation: messages, updated_at: new Date().toISOString() })
        });
      } else {
        await supabase('leads', {
          method: 'POST',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ email, ...fields, conversation: messages })
        });
      }
      saved = true;
    } catch (err) {
      console.error('Saving lead to Supabase failed:', err);
      await sendAlert('Lead save failed', err, messages);
    }
  }

  // If Supabase isn't available we can't tell whether we've emailed this lead
  // before, so we email anyway: a duplicate beats a lost lead.
  if (alreadyNotified) return;
  try {
    await transporter.sendMail({
      from: process.env.GMAIL_USER,
      to: OWNER_EMAIL,
      subject: `New BlackStone Lead${lead.score ? ` (${lead.score.toUpperCase()})` : ''}: ${lead.name || email}`,
      text: leadEmailText(lead, email) + (saved ? '\nSaved to your Supabase leads table.' : '\nNot saved to Supabase (check the alert email or Render logs).')
    });
    if (saved) {
      await supabase(`leads?email=eq.${encodeURIComponent(email)}`, {
        method: 'PATCH',
        body: JSON.stringify({ notified: true })
      });
    }
  } catch (mailErr) {
    console.error('Lead email failed:', mailErr);
    await sendAlert('Lead email failed', mailErr, messages);
  }
}

// ---------- HEALTH CHECK ----------
// UptimeRobot pings this every few minutes. Also keeps Render's free tier awake.
// It also touches Supabase, so the free project never pauses for inactivity.
app.get('/health', async (req, res) => {
  let database = 'not configured';
  if (supabaseReady) {
    try {
      await supabase('leads?select=id&limit=1');
      database = 'ok';
    } catch (err) {
      database = 'error';
      console.error('Supabase health check failed:', err.message);
      sendAlert('Supabase unreachable', err);
    }
  }
  res.json({ status: 'ok', database, time: new Date().toISOString() });
});

// ---------- CHAT ----------
app.post('/api/chat', async (req, res) => {
  const { messages } = req.body || {};

  try {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (isRateLimited(ip)) {
      return res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
    }

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages array is required' });
    }

    const anthropicMessages = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, content: m.content }));

    // 1. Get Claude's reply (with one retry). If it still fails, alert you
    //    and give the visitor the friendly fallback instead of an error.
    let reply;
    try {
      const completion = await askClaudeWithRetry(anthropicMessages);
      reply = completion.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
    } catch (aiErr) {
      console.error('Claude failed after retry:', aiErr);
      await sendAlert('AI reply failed', aiErr, messages);
      return res.json({ reply: FALLBACK_REPLY, bookingLink: BOOKING_LINK });
    }

    // 2. Lead capture. Once the visitor has shared an email, save the lead to
    //    Supabase and notify you. Runs in the background after the reply.
    const fullText = messages
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
      .join(' ');
    const email = extractEmail(fullText);

    let bookingLink = null;
    if (email) {
      bookingLink = BOOKING_LINK;
      processLead(anthropicMessages, email.toLowerCase()).catch((err) =>
        console.error('Lead processing crashed:', err)
      );
    }

    res.json({ reply, bookingLink });
  } catch (err) {
    console.error(err);
    await sendAlert('Unexpected server error', err, messages);
    res.json({ reply: FALLBACK_REPLY, bookingLink: BOOKING_LINK });
  }
});

// Catch crashes that happen outside a request.
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
  sendAlert('Unhandled rejection', err);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  sendAlert('Uncaught exception', err);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
