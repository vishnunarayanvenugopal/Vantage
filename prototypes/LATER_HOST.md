# Later: a cheap host for other people

Written 29 Nov 2026. Not built. The laptop on port 4180 stays the personal copy.

## What to buy

- One Hetzner CX23 in Falkenstein or Helsinki: 2 shared CPUs, 4 GB memory, 40 GB disk. About €5.49 a month, paid monthly. List price checked 29 Nov 2026, before tax.
- A free name from DuckDNS, such as `yourname.duckdns.org`, until a paid domain is worth it.
- Backups on Backblaze B2. The first 10 GB are free.
- Chat model: Claude Haiku 5.5. About $0.10 per million input tokens and $0.50 per million output tokens when the prompt is under 100,000 tokens. A cached prompt prefix is $0.01 per million. GPT-6 Luna is the same price, not a saving. GPT-5 nano is about half and is the wrong first choice for tool calls.

India VPS cards that say ₹599 or ₹649 a month need the whole term paid up front, and the matching 2 CPU / 4 GB box costs more than this. Use one of those only if the page feels slow from India.

A quiet month for a few people is about $7–12: the server, no domain fee, a free backup, and a small model bill.

## How it is shaped

One HTTPS address. The browser uses a cookie. A phone uses `POST /api/v1/login` and sends the token on the same `/api` routes. One Postgres. One owner per person. A nightly encrypted dump of the whole database. Ports 22, 80, and 443 only.

The phone is another client. It is not a second server. Lengthen the device token past 8 hours before shipping an app.

Do not copy the personal rows onto that machine. Do not use a free Gemini tier: those prompts can be used to train, and they contain people's rows.

## A phone, and daily samples from the phone's health store

Not built. The phone is another client of this same server. It signs in with `POST /api/v1/login` and keeps the token. Lengthen that token past 8 hours before shipping the app.

Each morning the phone reads the samples the person allowed (a step count, a body reading, a workout) and sends `{ source, day, value, unit }`. The source is the phone's own identifier. The server does not know those identifiers.

A stored map says which source writes which field of which table. The map is proposed in chat from the tables the person already has, and one yes saves it. A source with no map is listed and not written. Nothing is invented to fill a field.

After the rows are saved, the same page builder draws the table. The phone does not have its own dashboard rules.

## Before anyone else is invited

This build is still one account. Other people each need their own login. They create their own tables and dashboards in chat, with one yes. The server does not ship sample rows.
