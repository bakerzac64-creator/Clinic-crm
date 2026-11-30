# Throwaway demo image: the app and its own Postgres 16 in one container, filled
# with the fake demo clinics on every start. Not the production setup (that is
# the root Dockerfile + RDS in AWS Sydney). Never load real client data here.
#
# Postgres 16 is required: the migrations use GRANT ... WITH INHERIT FALSE,
# which Postgres 15 (Debian's default package) rejects.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build \
  && cp -r .next/static .next/standalone/.next/static \
  && (cp -r public .next/standalone/ 2>/dev/null || true)

FROM postgres:16-bookworm
COPY --from=build /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=build --chown=postgres:postgres /app /app
ENV NODE_ENV=production DEMO_MODE=1 NEXT_TELEMETRY_DISABLED=1 PORT=10000 HOSTNAME=0.0.0.0
EXPOSE 10000
USER postgres
ENTRYPOINT []
CMD ["bash", "demo/start.sh"]
