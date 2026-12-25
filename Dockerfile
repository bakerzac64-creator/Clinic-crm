# Production image for AWS ECS Fargate / App Runner in ap-southeast-2 (Sydney).
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# One-off database migrations (ECS run-task): needs the scripts and tsx, not the web build.
FROM node:22-alpine AS migrate
WORKDIR /app
ENV NODE_ENV=production NODE_EXTRA_CA_CERTS=/app/rds-ca.pem
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY scripts ./scripts
COPY db ./db
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/ap-southeast-2/ap-southeast-2-bundle.pem /app/rds-ca.pem
COPY --chmod=755 deploy/aws/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN addgroup -S app && adduser -S app -G app
USER app
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["npx", "tsx", "scripts/migrate.ts"]

FROM node:22-alpine AS run
WORKDIR /app
# NODE_EXTRA_CA_CERTS lets the app verify the RDS certificate (sslmode=verify-full).
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 NODE_EXTRA_CA_CERTS=/app/rds-ca.pem
RUN addgroup -S app && adduser -S app -G app
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/ap-southeast-2/ap-southeast-2-bundle.pem /app/rds-ca.pem
COPY --chmod=755 deploy/aws/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --from=build --chown=app:app /app/.next/standalone ./
COPY --from=build --chown=app:app /app/.next/static ./.next/static
USER app
EXPOSE 3000
HEALTHCHECK CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "server.js"]
