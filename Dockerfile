FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /pocketbox/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server/ ./
RUN mkdir -p data && chown node:node data
USER node
EXPOSE 3700
CMD ["node", "server.js"]
