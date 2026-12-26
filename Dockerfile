FROM node:24-alpine3.25

WORKDIR /app

# Refresh the base packages and use Alpine's FFmpeg before npm postinstall.
RUN apk upgrade --no-cache && apk add --no-cache su-exec ffmpeg
ENV FFMPEG_BIN=/usr/bin/ffmpeg

# Ship the same pinned account runtime as the Debian/Ubuntu installer.
# Bubblewrap 0.13 requires mount_setattr, denied by the sandbox policy. Fetch
# only the signed 0.12 package from 3.24/main and resolve dependencies on 3.25.
ARG INSTALL_AI_CODEX_SANDBOX=true
RUN if [ "$INSTALL_AI_CODEX_SANDBOX" = "true" ]; then \
      apk fetch --no-cache --repositories-file /dev/null \
        --repository https://dl-cdn.alpinelinux.org/alpine/v3.24/main \
        --output /tmp "bubblewrap~0.12" \
      && apk add --no-cache /tmp/bubblewrap-*.apk \
      && rm /tmp/bubblewrap-*.apk \
      && npm install --global @openai/codex@0.154.0 \
      && npm cache clean --force; \
    fi

# Copy package files
COPY package.json package-lock.json ./

# Native build tools and npm's own dependency tree are only needed during build.
RUN apk add --no-cache --virtual .build-deps python3 make g++ \
    && npm ci --omit=dev \
    && apk del .build-deps \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Copy application code
COPY src ./src
COPY public ./public
COPY .env.example ./.env.example
COPY scripts/check-ai-runtime.mjs ./scripts/check-ai-runtime.mjs

# Set environment variables
ENV DATA_DIR=/data
ENV PORT=3000
ENV NODE_ENV=production
ENV AI_CODEX_ENABLED=true

# Create data directory
RUN mkdir -p /data

# Create the account used by the entrypoint.
RUN addgroup -S app && adduser -S -G app app && chown -R app:app /app /data

# Entrypoint performs compatibility permission fix for mounted volumes, then drops privileges
COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Expose port
EXPOSE 3000

# Define volume for data persistence
VOLUME ["/data"]

# Start application
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
