# eezee-radius web app (API + UI). FreeRADIUS runs in its own container; see
# docker-compose.yml.
FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    EEZEE_DATA_DIR=/data \
    RADIUS_SHARED_DIR=/shared

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public

# Runs as the unprivileged `node` user (uid 1000). The FreeRADIUS supervisor
# gives this uid write access to the shared requests directory.
RUN mkdir -p /data /shared && chown node:node /data
USER node

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:8080/session >/dev/null || exit 1

CMD ["node", "src/server.js"]
