FROM node:22-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production \
    DISPLAY=:99

WORKDIR /app
COPY package.json ./
# Chromium (full browser for the sign-in window, headless shell for password mode), a virtual
# screen (Xvfb) and noVNC so you can use that browser from a phone or tablet.
RUN apt-get update \
 && apt-get install -y --no-install-recommends xvfb x11vnc novnc websockify fonts-liberation \
 && npm install --omit=dev \
 && npx playwright install --with-deps chromium \
 && rm -rf /root/.npm /var/lib/apt/lists/*

COPY login.mjs ./

USER node
CMD ["node", "login.mjs"]
