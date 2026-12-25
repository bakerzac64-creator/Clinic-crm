# Deploying to AWS Sydney (ap-southeast-2)

Not deployed yet. This is the intended shape, chosen so that client data, backups and logs stay in Australia (APP 8). Vercel is fine for a marketing site but not for this app, because its functions and logs can run outside Australia.

## Components

| Piece | Service (all ap-southeast-2) |
|---|---|
| Web app | The `Dockerfile` image on ECS Fargate behind an ALB (or App Runner for less setup) |
| Database | RDS for PostgreSQL 16, Multi-AZ, encrypted, automated backups in-region |
| Secrets | Secrets Manager: `DATABASE_URL`, `APP_ENCRYPTION_KEY` |
| Logs | CloudWatch Logs in ap-southeast-2. The app logs no client data on purpose |
| Inbound booking emails | See below |

## Database roles

`npm run db:migrate` must run as the RDS master user (`DATABASE_ADMIN_URL`), from a one-off ECS task or CI job, never from the web app. It creates:

- `crm_app`: the only login the web app gets. Not a superuser, no BYPASSRLS. Set its password with `CRM_APP_PASSWORD` on the migrate run.
- `crm_platform`: the super-admin console's role; no table grants.
- `crm_platform_reader`: owns the count-only platform functions.

The web task's `DATABASE_URL` must use `crm_app`. Give the master password to nobody else (break-glass only).

Note: `npm run db:seed` is for local/demo databases only.

## Inbound booking emails

Each clinic's address is `bookings+<token>@<INBOUND_EMAIL_DOMAIN>`. SES email receiving runs in Sydney (endpoint `inbound-smtp.ap-southeast-2.amazonaws.com`, checked 7 Dec 2026), so the email never leaves Australia:

1. Use a subdomain just for this, e.g. `INBOUND_EMAIL_DOMAIN=inbound.tendwise.com.au`, so the main domain's MX can stay with the staff mailbox (Microsoft 365). In Route 53 add `MX 10 inbound-smtp.ap-southeast-2.amazonaws.com` on that subdomain, and verify the subdomain as an SES identity in ap-southeast-2.
2. Create an SNS topic in ap-southeast-2, e.g. `fresha-inbound`, and an HTTPS subscription to `https://<app>/api/inbound/ses`. Set `SES_INBOUND_TOPIC_ARN` to the topic's ARN on the app first: the app checks every message's Amazon signature and topic, and confirms the subscription itself.
3. In SES (ap-southeast-2) → Email receiving: an active rule set with one rule for recipient `inbound.tendwise.com.au`, spam and virus scanning on, action **Publish to Amazon SNS topic** with **Base64** encoding.

The SNS action carries emails up to 150 KB (larger ones bounce). Fresha notifications are a few KB. If that ever bites, switch the action to S3 (Sydney) + a Lambda that posts the raw message to `POST /api/inbound/fresha/<token>`, which takes raw MIME or `{subject, text, html}`.

The app keeps only the parsed booking fields from each email, never the raw body.

## Outgoing email (Amazon SES, Sydney)

Tendwise sends every clinic's email from its own verified domain, with the clinic's name as the sender name and the clinic's address as Reply-To (Settings → Emails to clients). Without `EMAIL_FROM_ADDRESS` and an AWS key the app stays in test mode: emails are recorded on the Messages page with a "test" mark and nothing leaves.

1. Domain: `tendwise.com.au` is verified in SES ap-southeast-2 with Easy DKIM. Add a DMARC record (`_dmarc.tendwise.com.au TXT "v=DMARC1; p=none; rua=mailto:zb@tendwise.com.au"`) and, optionally, a custom MAIL FROM subdomain (`mail.tendwise.com.au`) so SPF aligns.
2. Configuration set, e.g. `tendwise-sending`, with an **event destination** to an SNS topic `ses-sending-events` (ap-southeast-2) for **Bounce, Complaint, Delivery, Reject, Rendering failure**. Add an HTTPS subscription to `https://<app>/api/inbound/ses-events`. Set `SES_EVENTS_TOPIC_ARN` on the app first; the app checks each message's Amazon signature and topic and confirms the subscription itself.
3. Keep the SES account-level suppression list on (bounces and complaints). The CRM keeps its own per-clinic list too, marks the client's email as bounced and adds a to-do to check it.
4. App settings: `EMAIL_FROM_ADDRESS=hello@tendwise.com.au` (any address on the verified domain), `SES_CONFIGURATION_SET=tendwise-sending`, `SES_REGION=ap-southeast-2`, and the `clinic-crm-sender` access key (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`). On ECS/App Runner use a task role with `ses:SendEmail`/`ses:SendRawEmail` instead and set `SES_USE_ROLE=1`. The IAM policy must allow the configuration set as well as the identity.
5. While SES is in the sandbox it only delivers to verified addresses (anything `@tendwise.com.au` works, since the whole domain is verified). Request production access once the website is live and the event topic is wired.
6. The scheduler (`POST /api/cron/automations`) sends approved automation emails and texts when they are due, between 8 am and 8 pm clinic time. Messages more than 2 days overdue are dropped.

Every client email carries the clinic's name and contact line and an unsubscribe link (`/u/<token>`, signed, never expires). Offer emails also carry one-click `List-Unsubscribe` headers (RFC 8058). Fresha already emails booking confirmations, reminders, review links and win-backs: those recipes stay off for Fresha clinics unless Fresha's own are turned off.

## Checklist before the first real clinic

- [ ] TLS on the ALB, HSTS, and `APP_BASE_URL` set to the https domain.
- [ ] `APP_ENCRYPTION_KEY` generated fresh and stored only in Secrets Manager.
- [ ] RDS backups on, restore tested.
- [ ] `ERROR_ALERT_EMAIL` set, plus a CloudWatch metric filter on `"event":"app_error"` with an alarm, so errors reach a person.
- [ ] `DB_POOL_MAX` × number of app tasks stays under the RDS instance's connection limit.
- [ ] CI runs the RLS tests on every deploy (`.github/workflows/ci.yml` already does).
- [ ] `main` is protected: changes go in by pull request and the `test` check must pass (needs GitHub Pro while the repo is private).
- [ ] `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` set, and the app's real hostname added to the "Tendwise signup" widget in Cloudflare.
- [ ] A privacy and health-advertising lawyer has reviewed the compliance brief in the spec.
