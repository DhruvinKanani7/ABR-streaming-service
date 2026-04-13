# ─────────────────────────────────────────────────────────────────────────────
# StreamForge — Worker Dockerfile (GPU-accelerated FFmpeg)
#
# WHY THIS BASE IMAGE:
#   node:20-alpine + apk ffmpeg  →  CPU-only FFmpeg (libx264 software encoder)
#   nvidia/cuda + FFmpeg built with --enable-nvenc  →  GPU encoder (h264_nvenc)
#
# The NVIDIA CUDA base image ships the CUDA runtime libraries that h264_nvenc
# needs. We install FFmpeg from the Jellyfin static build which includes nvenc,
# vaapi, and all hardware accelerators already compiled in — no build step needed.
#
# ─────────────────────────────────────────────────────────────────────────────
#
# GPU_ENCODER environment variable controls which encoder is used at runtime:
#   nvenc  → NVIDIA GPU  (recommended — fastest, lowest CPU usage)
#   vaapi  → Intel / AMD GPU via /dev/dri
#   cpu    → software libx264 (fallback, works without any GPU)
#
# ─────────────────────────────────────────────────────────────────────────────
#
# HOW TO CHOOSE YOUR BASE:
#
#   If you have NVIDIA GPU  → use the nvidia/cuda section (default below)
#   If you have Intel iGPU  → switch to node:20-bookworm-slim + apt ffmpeg
#   If no GPU               → use node:20-alpine + apk ffmpeg (cpu mode)
#
# ─────────────────────────────────────────────────────────────────────────────

# ── OPTION A: NVIDIA GPU (uncomment this block, comment out Option B) ─────────
# Requires: NVIDIA driver on host + nvidia-container-toolkit installed
# docker-compose.yml must have the `deploy: resources: reservations: devices` block

FROM nvidia/cuda:12.3.1-runtime-ubuntu22.04 AS gpu-base

# Suppress interactive prompts during apt
ENV DEBIAN_FRONTEND=noninteractive

# Install Node.js 20, curl, wget, ca-certs
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl wget ca-certificates gnupg xz-utils && \
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && \
    apt-get install -y --no-install-recommends nodejs && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# Install static FFmpeg build that includes nvenc, vaapi, x264, x265, aac
# Jellyfin's static build is pre-compiled with all hardware encoders enabled
RUN mkdir -p /opt/ffmpeg && \
    wget -qO /tmp/ffmpeg.tar.xz \
      "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz" && \
    tar -xf /tmp/ffmpeg.tar.xz -C /opt/ffmpeg --strip-components=1 && \
    ln -sf /opt/ffmpeg/bin/ffmpeg  /usr/local/bin/ffmpeg && \
    ln -sf /opt/ffmpeg/bin/ffprobe /usr/local/bin/ffprobe && \
    rm /tmp/ffmpeg.tar.xz

WORKDIR /app

COPY worker/package.json ./
RUN npm install --omit=dev

COPY worker/ ./

# Default to NVENC — override in docker-compose.yml env to 'vaapi' or 'cpu'
ENV GPU_ENCODER=nvenc

CMD ["node", "worker.js"]


# ── OPTION B: CPU only / Intel VAAPI (comment out above, uncomment below) ─────
# Use this if you have no NVIDIA GPU. FFmpeg from apt includes VAAPI.
# Set GPU_ENCODER=vaapi in docker-compose.yml and add /dev/dri device.

# FROM node:20-slim
# RUN apt-get update && apt-get install -y --no-install-recommends \
#     ffmpeg && apt-get clean && rm -rf /var/lib/apt/lists/*
# WORKDIR /app
# COPY worker/package.json ./
# RUN npm install --omit=dev
# COPY worker/ ./
# ENV GPU_ENCODER=cpu
# CMD ["node", "worker.js"]
