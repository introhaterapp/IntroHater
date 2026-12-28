FROM node:20-slim

# System ffmpeg: on Linux the app points fluent-ffmpeg at the system
# binary. (ffmpeg-static/ffprobe-static are only used on Windows.)
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files and install the exact locked dependency tree
COPY package*.json ./
RUN npm ci --ignore-scripts

# Copy source code
COPY server.js .
COPY src ./src
COPY docs ./docs
COPY web ./web
COPY tests ./tests
COPY scripts ./scripts
COPY run-dump-import.js .

# Build the Astro frontend into dist/, then run tests
RUN npm run build
RUN npm test

# Drop devDependencies again for the runtime image
RUN npm prune --omit=dev

# Ensure data directory exists and hand the app to the node user
RUN mkdir -p src/data && chown -R node:node /app

# Expose port (canonical default: 7005, matching src/config/constants.js;
# hosts may override via the PORT env var — Render sets PORT=10000)
EXPOSE 7005

# Environment variables
ENV PORT=7005
ENV NODE_ENV=production

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 7005) + '/api/stats').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Start command
CMD ["node", "server.js"]
