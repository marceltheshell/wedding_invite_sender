# survey-blast

Send a single SurveyMonkey link to a CSV of contacts over two channels:

- **Email** — free, via SMTP (Nodemailer). Use a free Gmail/Outlook account or your own SMTP server.
- **SMS** — via **Twilio**. Takes just the phone number (no carrier needed); Twilio handles routing.

This is a standalone Node script — it is **not** part of the flex2-orchestration service.

## Setup

```bash
cd survey-blast
npm install
cp .env.example .env      # then edit .env
```

Edit `.env`:
- `SURVEY_URL` — your SurveyMonkey link (Collector → Web Link → copy the `https://www.surveymonkey.com/r/...` URL).
- **Email (SMTP):** For Gmail, enable 2FA, create an **App Password** at
  https://myaccount.google.com/apppasswords, and paste it as `SMTP_PASS`
  (Gmail rejects your normal password for SMTP). Free Gmail caps at ~500 recipients/day.
- **SMS (Twilio):** From https://console.twilio.com set `TWILIO_ACCOUNT_SID`,
  `TWILIO_AUTH_TOKEN`, and an SMS-enabled `TWILIO_FROM_NUMBER` (E.164, e.g. `+14155551234`).

> **Twilio prerequisites for real US traffic:** a funded Twilio account (~$0.0079/SMS),
> an SMS-capable number (~$1.15/mo), and **10DLC brand + campaign registration** for
> A2P sending — unregistered US traffic gets filtered/blocked. On a *trial* account you
> can only text numbers you've verified in the console. Do a `--dry-run` first, then a
> `--limit 1` live test to your own phone before the full run.

## CSV format

Header row required. Columns are case-insensitive and order-independent:

| column  | required | notes |
|---------|----------|-------|
| `name`  | optional | fills `{{name}}` in templates (defaults to "there") |
| `email` | optional | recipient email |
| `phone` | optional | E.164 (`+15551234567`) or US 10-digit (`555-123-4567`) — normalized automatically |

See `contacts.example.csv`. A row needs **either** a valid email **or** a valid phone,
or it's reported as skipped. Duplicate emails/phones within the file are sent only once.

## Usage

```bash
# Preview both channels without sending (no creds needed for dry-run):
node send.js --csv contacts.csv --dry-run

# Send email + SMS:
node send.js --csv contacts.csv

# One channel only:
node send.js --csv contacts.csv --email-only
node send.js --csv contacts.csv --sms-only

# Live-test on the first row, then resume the rest without re-sending:
node send.js --csv contacts.csv --limit 1
node send.js --csv contacts.csv --resume
```

Every send is logged to `results.csv` (timestamp, channel, recipient, status, detail —
`detail` holds the Twilio message SID for SMS). `--resume` reads that log and skips any
`channel|recipient` already marked `sent`, so it's safe to re-run after a crash, a
rate-limit, or a daily cap.

## Templates

- `email-template.txt` — email body (supports `{{name}}`, `{{url}}`). Subject is `EMAIL_SUBJECT` in `.env`.
- `sms-template.txt` — SMS text. **Keep it short** — over 160 chars becomes multiple billed segments.

## Compliance

Only message people who opted in. For SMS, include an opt-out ("Reply STOP") — Twilio
auto-handles STOP/START — and honor it. For email, honor unsubscribe requests (CAN-SPAM).
This tool does not manage consent for you.
```
