FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public
COPY tools ./tools
# The server runs as another user than the one the files belong to. Git writes them with the umask of
# whoever checks out, and COPY keeps that, so a strict one (077) would leave them unreadable here.
RUN chmod -R a+rX /app
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data
VOLUME /data
EXPOSE 3000
USER node
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "server.js"]
