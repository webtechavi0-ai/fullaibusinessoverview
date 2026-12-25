FROM node:24-bookworm-slim

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app/data \
    && chown node:node /app/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY *.js ./

ENV NODE_ENV=production \
    BACKEND_HOST=0.0.0.0 \
    PORT=3001 \
    PROJECTS_DB_PATH=/app/data/projects.sqlite

USER node
EXPOSE 3001
CMD ["node", "server.js"]
