#!/usr/bin/env node
// survey-blast — send a SurveyMonkey link to a CSV of contacts.
//   Email  : free, via SMTP (Nodemailer).
//   SMS    : via Twilio (needs only the phone number; Twilio routes the carrier).
//
// Usage:
//   node send.js --csv contacts.csv                 # send email + SMS
//   node send.js --csv contacts.csv --dry-run       # print, don't send
//   node send.js --csv contacts.csv --email-only
//   node send.js --csv contacts.csv --sms-only
//   node send.js --csv contacts.csv --limit 10 --resume
//
// Config lives in .env (copy .env.example). See README.md.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "csv-parse/sync";
import nodemailer from "nodemailer";
import twilio from "twilio";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env") });

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const args = { csv: null, dryRun: false, emailOnly: false, smsOnly: false, resume: false, limit: Infinity };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--csv") args.csv = argv[++i];
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--email-only") args.emailOnly = true;
    else if (a === "--sms-only") args.smsOnly = true;
    else if (a === "--resume") args.resume = true;
    else if (a === "--limit") args.limit = parseInt(argv[++i], 10);
    else if (a === "--help" || a === "-h") args.help = true;
    else if (!args.csv && !a.startsWith("--")) args.csv = a; // positional csv path
  }
  return args;
}

const HELP = `survey-blast — email (free SMTP) + SMS (Twilio) a survey link to a CSV list

  --csv <path>     Path to contacts CSV (default: contacts.csv / CONTACTS_CSV)
  --dry-run        Print what would be sent; send nothing (no creds needed)
  --email-only     Only send emails
  --sms-only       Only send SMS
  --resume         Skip recipients already recorded as sent in results.csv
  --limit <n>      Only process the first n contacts
  -h, --help       Show this help

CSV columns (header row required, case-insensitive, order-independent):
  name     optional  — used for {{name}} in templates
  email    optional  — recipient email
  phone    optional  — recipient phone; E.164 (+15551234567) or US 10-digit

A row with neither a usable email nor a usable phone is reported as skipped.`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeHeader(h) {
  return String(h || "").trim().toLowerCase();
}

// Normalize a phone to E.164. US-centric default: bare 10-digit -> +1XXXXXXXXXX,
// 11-digit starting with 1 -> +1XXXXXXXXXX. Already-"+"-prefixed numbers are kept.
// Returns null if it can't produce a plausible E.164 number.
function toE164(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (s.startsWith("+")) {
    const d = s.slice(1).replace(/\D/g, "");
    return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
  }
  const d = s.replace(/\D/g, "");
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return null;
}

function render(template, vars) {
  return String(template).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) =>
    vars[k] != null ? String(vars[k]) : ""
  );
}

function readTemplate(file, fallback) {
  const p = path.join(__dirname, file);
  if (fs.existsSync(p)) return fs.readFileSync(p, "utf8").trim();
  return fallback;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Results log (also powers --resume)
// ---------------------------------------------------------------------------
const RESULTS_PATH = path.join(__dirname, "results.csv");

function csvEscape(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function appendResult(row) {
  const header = "timestamp,channel,recipient,status,detail\n";
  if (!fs.existsSync(RESULTS_PATH)) fs.writeFileSync(RESULTS_PATH, header);
  fs.appendFileSync(
    RESULTS_PATH,
    [row.timestamp, row.channel, row.recipient, row.status, row.detail].map(csvEscape).join(",") + "\n"
  );
}

// Set of "channel|recipient" pairs already sent successfully, for --resume.
function loadAlreadySent() {
  const done = new Set();
  if (!fs.existsSync(RESULTS_PATH)) return done;
  const rows = parse(fs.readFileSync(RESULTS_PATH, "utf8"), {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
  });
  for (const r of rows) {
    if (r.status === "sent") done.add(`${r.channel}|${r.recipient}`);
  }
  return done;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }

  const surveyUrl = process.env.SURVEY_URL;
  if (!surveyUrl) fail("SURVEY_URL is not set in .env");

  const csvPath = path.resolve(
    args.csv || process.env.CONTACTS_CSV || path.join(__dirname, "contacts.csv")
  );
  if (!fs.existsSync(csvPath)) fail(`CSV not found: ${csvPath}`);

  const doEmail = !args.smsOnly;
  const doSms = !args.emailOnly;
  const delayMs = parseInt(process.env.SEND_DELAY_MS || "1500", 10);

  const subjectTpl = process.env.EMAIL_SUBJECT || "We'd love your feedback";
  const emailBodyTpl = readTemplate(
    "email-template.txt",
    "Hi {{name}},\n\nWe'd really appreciate a moment of your time. Please take our short survey:\n\n{{url}}\n\nThank you!"
  );
  const smsBodyTpl = readTemplate(
    "sms-template.txt",
    "Hi {{name}}, we'd love your feedback — please take our short survey: {{url}}"
  );

  const records = parse(fs.readFileSync(csvPath, "utf8"), {
    columns: (hdrs) => hdrs.map(normalizeHeader),
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
  });
  if (records.length === 0) fail("CSV has no data rows.");

  const alreadySent = args.resume ? loadAlreadySent() : new Set();
  const seenEmail = new Set();
  const seenPhone = new Set();

  // Build clients (skipped in dry-run so previews need no creds).
  let transporter = null;
  let twilioClient = null;
  let twilioFrom = null;
  if (!args.dryRun) {
    if (doEmail) {
      transporter = buildTransporter();
      try {
        await transporter.verify();
      } catch (e) {
        fail(`SMTP connection/verify failed: ${e.message}`);
      }
    }
    if (doSms) {
      ({ client: twilioClient, from: twilioFrom } = buildTwilio());
    }
  }

  const mailFrom = process.env.MAIL_FROM || process.env.SMTP_USER;
  const stats = { rows: 0, emailSent: 0, emailFail: 0, smsSent: 0, smsFail: 0, skipped: 0 };
  const nowIso = () => new Date().toISOString();

  let processed = 0;
  for (const rec of records) {
    if (processed >= args.limit) break;
    processed++;
    stats.rows++;

    const rawName = rec.name || rec.first_name || "";
    const vars = { name: rawName || "there", url: surveyUrl };
    const email = (rec.email || "").trim();
    const phoneRaw = (rec.phone || rec.phone_number || rec.mobile || "").trim();

    let usable = false;

    // ---- Email ----
    if (doEmail && email) {
      usable = true;
      if (!EMAIL_RE.test(email)) {
        stats.emailFail++;
        appendResult({ timestamp: nowIso(), channel: "email", recipient: email, status: "invalid", detail: "bad email format" });
        log(`FAIL email → ${email}: bad format`);
      } else if (seenEmail.has(email.toLowerCase())) {
        log(`skip (dup email in CSV) → ${email}`);
      } else {
        seenEmail.add(email.toLowerCase());
        if (args.resume && alreadySent.has(`email|${email}`)) {
          stats.skipped++;
          log(`skip (already sent) email → ${email}`);
        } else {
          const subject = render(subjectTpl, vars);
          const text = render(emailBodyTpl, vars);
          if (args.dryRun) {
            log(`[dry-run] EMAIL → ${email}\n         subj: ${subject}\n         body: ${text.replace(/\n/g, "\n               ")}`);
            stats.emailSent++;
          } else {
            try {
              await transporter.sendMail({ from: mailFrom, to: email, subject, text });
              stats.emailSent++;
              appendResult({ timestamp: nowIso(), channel: "email", recipient: email, status: "sent", detail: subject });
              log(`sent email → ${email}`);
            } catch (e) {
              stats.emailFail++;
              appendResult({ timestamp: nowIso(), channel: "email", recipient: email, status: "failed", detail: e.message });
              log(`FAIL email → ${email}: ${e.message}`);
            }
            await sleep(delayMs);
          }
        }
      }
    }

    // ---- SMS (Twilio) ----
    if (doSms && phoneRaw) {
      usable = true;
      const e164 = toE164(phoneRaw);
      if (!e164) {
        stats.smsFail++;
        appendResult({ timestamp: nowIso(), channel: "sms", recipient: phoneRaw, status: "invalid", detail: "unparseable phone (need E.164 or US 10-digit)" });
        log(`FAIL sms → ${phoneRaw}: unparseable phone`);
      } else if (seenPhone.has(e164)) {
        log(`skip (dup phone in CSV) → ${e164}`);
      } else {
        seenPhone.add(e164);
        if (args.resume && alreadySent.has(`sms|${e164}`)) {
          stats.skipped++;
          log(`skip (already sent) sms → ${e164}`);
        } else {
          const body = render(smsBodyTpl, vars);
          if (args.dryRun) {
            log(`[dry-run] SMS   → ${e164}\n         body: ${body}`);
            stats.smsSent++;
          } else {
            try {
              const msg = await twilioClient.messages.create({ from: twilioFrom, to: e164, body });
              stats.smsSent++;
              appendResult({ timestamp: nowIso(), channel: "sms", recipient: e164, status: "sent", detail: msg.sid });
              log(`sent sms → ${e164} (${msg.sid})`);
            } catch (e) {
              stats.smsFail++;
              appendResult({ timestamp: nowIso(), channel: "sms", recipient: e164, status: "failed", detail: e.message });
              log(`FAIL sms → ${e164}: ${e.message}`);
            }
            await sleep(delayMs);
          }
        }
      }
    }

    if (!usable) {
      stats.skipped++;
      log(`skip row (no usable ${doEmail ? "email" : ""}${doEmail && doSms ? "/" : ""}${doSms ? "phone" : ""}): ${JSON.stringify(rec)}`);
    }
  }

  console.log("\n──────── summary ────────");
  console.log(`rows processed : ${stats.rows}`);
  if (doEmail) console.log(`email  sent/fail: ${stats.emailSent}/${stats.emailFail}`);
  if (doSms) console.log(`sms    sent/fail: ${stats.smsSent}/${stats.smsFail}`);
  console.log(`skipped        : ${stats.skipped}`);
  if (args.dryRun) console.log("(dry-run — nothing was actually sent)");
  else console.log(`results log    : ${RESULTS_PATH}`);
}

function buildTransporter() {
  const host = process.env.SMTP_HOST;
  const port = parseInt(process.env.SMTP_PORT || "587", 10);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) {
    fail("SMTP_HOST, SMTP_USER, and SMTP_PASS must all be set in .env (or use --sms-only)");
  }
  const secure = (process.env.SMTP_SECURE || (port === 465 ? "true" : "false")) === "true";
  return nodemailer.createTransport({ host, port, secure, auth: { user, pass } });
}

function buildTwilio() {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  if (!sid || !token || !from) {
    fail("TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER must all be set in .env (or use --email-only)");
  }
  return { client: twilio(sid, token), from };
}

function log(msg) {
  console.log(msg);
}

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

main().catch((e) => fail(e.stack || e.message));
