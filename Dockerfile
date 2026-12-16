FROM node:20-slim

# Install FFmpeg
RUN apt-get update && \
    apt-get install -y ffmpeg && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm install

# Copy source code
COPY server.js .
COPY src ./src
COPY docs ./docs
COPY tests ./tests

# Run tests
RUN npm test

# Ensure data directory exists
RUN mkdir -p src/data

# Expose port (canonical default: 7005, matching src/config/constants.js;
# hosts may override via the PORT env var — Render sets PORT=10000)
EXPOSE 7005

# Environment variables
ENV PORT=7005
ENV NODE_ENV=production

# Start command
CMD ["node", "server.js"]
