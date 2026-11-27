// WhatsApp Support Agent: Meta webhook -> OpenAI (with booking tools) -> instant reply, 24/7
import 'dotenv/config';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import mysql from 'mysql2/promise';

const E = process.env;
const TZ = E.TZ_NAME || 'Asia/Kolkata';
const OPEN = Number(E.OPEN_HOUR || 10), CLOSE = Number(E.CLOSE_HOUR || 19), SLOT = Number(E.SLOT_MIN || 30);
const CLOSED_DAYS = (E.CLOSED_DAYS || 'Sunday').split(',').map(s => s.trim()).filter(Boolean);
const MODEL = E.OPENAI_MODEL || 'gpt-4.1-mini';
const GRAPH = `https://graph.facebook.com/${E.WA_API_VER || 'v23.0'}/${E.WA_PHONE_ID}/messages`;

const db = mysql.createPool({ host: E.DB_HOST, user: E.DB_USER, password: E.DB_PASS, database: E.DB_NAME, dateStrings: true });

// ---------- time + booking ----------
const nowLocal = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'long'
  }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday };
};
const weekdayOf = d => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
const hhmm = m => `${String((m / 60) | 0).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

async function freeSlots(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'date must be YYYY-MM-DD' };
  if (CLOSED_DAYS.includes(weekdayOf(date))) return { date, closed: true, slots: [] };
  const [rows] = await db.query("SELECT TIME_FORMAT(start_at,'%H:%i') t FROM appointments WHERE DATE(start_at)=?", [date]);
  const taken = new Set(rows.map(r => r.t)), n = nowLocal(), slots = [];
  for (let m = OPEN * 60; m + SLOT <= CLOSE * 60; m += SLOT) {
    const t = hhmm(m);
    if (taken.has(t) || date < n.date || (date === n.date && t <= n.time)) continue;
    slots.push(t);
  }
  return { date, slots };
}

async function book({ name, date, time, reason = '' }, phone) {
  const { slots = [], closed } = await freeSlots(date);
  if (closed) return { ok: false, message: 'Closed that day' };
  if (!slots.includes(time)) return { ok: false, message: 'Slot not available', available: slots.slice(0, 6) };
  try {
    const [r] = await db.query('INSERT INTO appointments (name, phone, start_at, reason) VALUES (?,?,?,?)',
      [name, phone, `${date} ${time}:00`, reason]);
    return { ok: true, id: r.insertId, name, date, time, reason, phone };
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return { ok: false, message: 'Slot just got taken' };
    throw e;
  }
}

// ---------- WhatsApp ----------
const wa = body => fetch(GRAPH, {
  method: 'POST', headers: { Authorization: `Bearer ${E.WA_TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ messaging_product: 'whatsapp', ...body })
}).then(async r => { if (!r.ok) console.error('WA send:', await r.text()); });
const reply = (to, text) => wa({ to, type: 'text', text: { body: text.slice(0, 4000) } });

// owner alert (template needed: business-initiated message)
const notifyOwner = text => E.WA_TO && (E.WA_TEMPLATE
  ? wa({ to: E.WA_TO, type: 'template', template: { name: E.WA_TEMPLATE, language: { code: E.WA_LANG || 'en' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: text.replace(/\s*\n+\s*/g, ' | ').slice(0, 900) }] }] } })
  : reply(E.WA_TO, text));

// ---------- AI agent ----------
const tools = [
  { type: 'function', function: { name: 'check_availability', description: 'Get free appointment slots for a date.',
    parameters: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['date'] } } },
  { type: 'function', function: { name: 'book_appointment', description: 'Book a slot after the customer confirms name, date and time.',
    parameters: { type: 'object', properties: {
      name: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD' },
      time: { type: 'string', description: 'HH:MM 24h' }, reason: { type: 'string' }
    }, required: ['name', 'date', 'time'] } } }
];

const sys = (phone, name) => {
  const n = nowLocal();
  return `You are the 24/7 WhatsApp support agent for ${E.BUSINESS_NAME || 'our business'}.
Business info: ${E.BUSINESS_INFO || 'n/a'}
Today is ${n.weekday} ${n.date}, ${n.time} (${TZ}). Hours ${OPEN}:00-${CLOSE}:00, closed ${CLOSED_DAYS.join(', ') || 'never'}.
Customer: ${name || 'unknown'} (${phone}).
Rules:
- Reply in the customer's language and script: Hindi (देवनागरी), Hinglish (Roman Hindi) or English. Match how they write.
- Short, warm WhatsApp-style replies (1-4 lines). Use *bold* sparingly, max 1 emoji.
- You can check slots and book appointments with the tools. Confirm name, date, time before booking.
- Never invent prices, policies or slots. If you don't know, say the team will get back soon.`;
};

async function agent(phone, name) {
  const [hist] = await db.query('SELECT role, content FROM wa_messages WHERE phone=? ORDER BY id DESC LIMIT 20', [phone]);
  const messages = [{ role: 'system', content: sys(phone, name) }, ...hist.reverse()];
  let booking = null;
  for (let i = 0; i < 5; i++) {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { Authorization: `Bearer ${E.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages, tools })
    }).then(r => r.json());
    if (r.error) throw new Error(r.error.message);
    const msg = r.choices[0].message;
    messages.push(msg);
    if (!msg.tool_calls?.length) return { text: msg.content || '🙏', booking };
    for (const tc of msg.tool_calls) {
      let out;
      try {
        const a = JSON.parse(tc.function.arguments || '{}');
        out = tc.function.name === 'check_availability' ? await freeSlots(a.date)
            : tc.function.name === 'book_appointment' ? await book(a, phone)
            : { error: 'unknown tool' };
        if (tc.function.name === 'book_appointment' && out.ok) booking = out;
      } catch (e) { out = { error: e.message }; }
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(out) });
    }
  }
  return { text: 'Thoda issue aa gaya, hamari team jaldi reply karegi 🙏', booking };
}

async function handle(m, name) {
  const phone = m.from;
  const text = m.type === 'text' ? m.text.body
    : m.type === 'interactive' ? (m.interactive.button_reply?.title || m.interactive.list_reply?.title)
    : m.type === 'button' ? m.button.text : null;

  // dedup (Meta retries webhooks)
  const [ins] = await db.query('INSERT IGNORE INTO wa_messages (wa_id, phone, role, content) VALUES (?,?,?,?)',
    [m.id, phone, 'user', text || `[${m.type}]`]);
  if (!ins.affectedRows) return;

  wa({ status: 'read', message_id: m.id, typing_indicator: { type: 'text' } }); // blue ticks + "typing..."

  if (!text) return reply(phone, 'Abhi main sirf text messages samajh sakta hoon 🙏 Please type your message.');

  let out;
  try { out = await agent(phone, name); }
  catch (e) { console.error('Agent:', e.message); out = { text: 'Sorry, thoda technical issue hai. Hamari team jaldi reply karegi 🙏' }; }

  await reply(phone, out.text);
  await db.query('INSERT INTO wa_messages (phone, role, content) VALUES (?,?,?)', [phone, 'assistant', out.text]);
  if (out.booking) {
    const b = out.booking;
    notifyOwner(`💬 WhatsApp booking: ${b.name}, ${b.date} ${b.time}${b.reason ? ' - ' + b.reason : ''} (${b.phone})`)
      ?.catch(e => console.error('Owner notify:', e.message));
  }
}

// ---------- server ----------
const app = Fastify({ logger: false });

app.removeContentTypeParser('application/json');
app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
  req.rawBody = body; // needed for signature check
  try { done(null, JSON.parse(body.toString() || '{}')); } catch (e) { done(e); }
});

app.get('/', async () => ({ ok: true }));

// Meta webhook verification
app.get('/whatsapp', async (req, res) => {
  const q = req.query;
  if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === E.WA_VERIFY_TOKEN) return res.send(q['hub.challenge']);
  res.code(403).send();
});

// Incoming messages
app.post('/whatsapp', async (req, res) => {
  if (E.WA_APP_SECRET) {
    const sig = String(req.headers['x-hub-signature-256'] || '');
    const exp = 'sha256=' + crypto.createHmac('sha256', E.WA_APP_SECRET).update(req.rawBody || '').digest('hex');
    if (sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return res.code(401).send();
  }
  res.send('ok'); // ack fast, process in background
  for (const en of req.body?.entry || [])
    for (const ch of en.changes || [])
      for (const m of ch.value?.messages || [])
        handle(m, ch.value.contacts?.[0]?.profile?.name).catch(e => console.error('Handle:', e.message));
});

await app.listen({ port: Number(E.PORT || 5060), host: '0.0.0.0' });
console.log(`WhatsApp agent on :${E.PORT || 5060}`);
