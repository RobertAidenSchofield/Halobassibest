FROM node:22-alpine
LABEL org.opencontainers.image.source="https://github.com/RobertAidenSchofield/Halobassibest" \
      org.opencontainers.image.description="Unofficial self-hosted web remote for the HALO BassiNest" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
ARG VERSION=dev
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 APP_VERSION=$VERSION
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=60s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "src/index.js"]
