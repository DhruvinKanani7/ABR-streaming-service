# Base: Node + FFmpeg (jrottenberg/ffmpeg ships both)
FROM node:20-alpine

# Install ffmpeg and ffprobe
RUN apk add --no-cache ffmpeg

WORKDIR /app

COPY worker/package.json ./
RUN npm install --omit=dev

COPY worker/ ./

CMD ["node", "worker.js"]
