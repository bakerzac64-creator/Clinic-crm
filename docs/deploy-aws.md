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

## Checklist before the first real clinic

- [ ] TLS on the ALB, HSTS, and `APP_BASE_URL` set to the https domain.
- [ ] `APP_ENCRYPTION_KEY` generated fresh and stored only in Secrets Manager.
- [ ] RDS backups on, restore tested.
- [ ] CI runs the RLS tests on every deploy (`.github/workflows/ci.yml` already does).
- [ ] A privacy and health-advertising lawyer has reviewed the compliance brief in the spec.
