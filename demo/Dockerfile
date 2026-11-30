# Throwaway demo image: the app and its own Postgres in one container, filled
# with the fake demo clinics on every start. Not the production setup (that is
# the root Dockerfile + RDS in AWS Sydney). Never load real client data here.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends postgresql postgresql-contrib \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build && cp -r .next/static .next/standalone/.next/static && (cp -r public .next/standalone/ 2>/dev/null || true) && chown -R postgres:postgres /app
ENV NODE_ENV=production DEMO_MODE=1 PORT=10000 HOSTNAME=0.0.0.0
EXPOSE 10000
USER postgres
CMD ["bash", "demo/start.sh"]
