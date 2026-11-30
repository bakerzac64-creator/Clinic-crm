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

Each clinic's address is `bookings+<token>@<INBOUND_EMAIL_DOMAIN>`, and the mail receiver posts each message to `POST /api/inbound/fresha/<token>`.

Before choosing the receiver, check whether Amazon SES email receiving is offered in ap-southeast-2 at the time. If it is: SES receipt rule → S3 (Sydney) → Lambda → POST to the app. If it isn't, don't receive in a US/EU region, since the email holds client names. Use an Australian-hosted inbound email service instead, or a small mail receiver in the VPC.

## Checklist before the first real clinic

- [ ] TLS on the ALB, HSTS, and `APP_BASE_URL` set to the https domain.
- [ ] `APP_ENCRYPTION_KEY` generated fresh and stored only in Secrets Manager.
- [ ] RDS backups on, restore tested.
- [ ] CI runs the RLS tests on every deploy (`.github/workflows/ci.yml` already does).
- [ ] A privacy and health-advertising lawyer has reviewed the compliance brief in the spec.
