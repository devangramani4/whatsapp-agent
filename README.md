# WhatsApp Support Agent

AI support agent on WhatsApp that never logs off:
- Replies within seconds, with blue ticks + "typing..." straight away
- Speaks Hindi (देवनागरी), Hinglish and English, matching the customer
- Answers questions from your business info
- Checks slots and books appointments; WhatsApps you every booking
- Remembers each customer's last 20 messages

**Stack:** Node.js + Fastify, OpenAI Chat API, MySQL, WhatsApp Cloud API.

## Setup
1. `npm i`
2. Create a MySQL DB and import `schema.sql`
3. `cp .env.example .env` and fill in your values
4. Run it behind nginx with SSL
5. **Meta app → WhatsApp → Configuration:**
   - Callback URL: `https://YOUR_DOMAIN/whatsapp`
   - Verify token: your `WA_VERIFY_TOKEN`
   - Subscribe to the **messages** field
6. Optional: create a Utility template `booking_alert` with body `New booking: {{1}}` for booking alerts to you

## Keep it online 24/7 (pm2)
```bash
npm i -g pm2
pm2 start server.js --name whatsapp-agent
pm2 save && pm2 startup     # auto-restart on crash and reboot
pm2 logs whatsapp-agent
```
