# Madanapalle booking alerts checker. Works on Oracle's free Ampere (arm64) and x86 servers.
FROM mcr.microsoft.com/playwright:v1.66.1-noble

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npx playwright install chromium
COPY src ./src

ENV NODE_ENV=production ALERTS_DATA_DIR=/data HEADLESS=true
VOLUME ["/data"]
CMD ["node", "src/index.js"]
