'use strict';

const Fastify = require('fastify');
const path = require('path');
const fs = require('fs');
const fsp = require('fs').promises;
const { v4: uuidv4 } = require('uuid');
const { Queue } = require('bullmq');
const { Pool } = require('pg');
const { pipeline } = require('stream/promises');

// ─── Config ───────────────────────────────────────────────────────────────────

const PORT          = parseInt(process.env.PORT || '3000');
const REDIS_HOST    = process.env.REDIS_HOST || 'localhost';
const REDIS_PORT    = parseInt(process.env.REDIS_PORT || '6379');
const DATABASE_URL  = process.env.DATABASE_URL || 'postgres://streaming:streaming_dev@localhost:5432/streaming';
const UPLOADS_DIR   = process.env.UPLOADS_DIR || '/data/uploads';
const HLS_DIR       = process.env.HLS_DIR || '/data/hls';
const NGINX_HLS_URL = process.env.NGINX_HLS_URL || 'http://localhost:8080';

// ─── App ──────────────────────────────────────────────────────────────────────

const app = Fastify({ logger: true });

// CORS — allow browser to hit the API
app.register(require('@fastify/cors'), {
  origin: true,
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
});

// Multipart for file upload
app.register(require('@fastify/multipart'), {
  limits: {
    fileSize: 10 * 1024 * 1024 * 1024, // 10 GB
  },
});

// ─── DB Pool ──────────────────────────────────────────────────────────────────

const db = new Pool({ connectionString: DATABASE_URL });

// ─── Redis / Queue ────────────────────────────────────────────────────────────

const redisConn = { host: REDIS_HOST, port: REDIS_PORT, maxRetriesPerRequest: null };
const transcodeQueue = new Queue('video-transcoding', { connection: redisConn });

// ─── Ensure dirs ─────────────────────────────────────────────────────────────

async function ensureDirs() {
  await fsp.mkdir(UPLOADS_DIR, { recursive: true });
  await fsp.mkdir(HLS_DIR, { recursive: true });
}

// `pg` may return JSON/JSONB columns either as already-parsed values (array/object)
// or as raw strings depending on driver configuration.
function safeJsonParse(value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== 'string') return value; // already parsed
  try {
    return JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

// ─── Health ───────────────────────────────────────────────────────────────────

app.get('/health', async () => ({ status: 'ok', ts: new Date().toISOString() }));

// ─── Upload Video (multipart) ─────────────────────────────────────────────────
// POST /api/videos/upload
// Form fields: file (required), renditions (optional, comma-separated)
// Returns: { videoId, filename, size, status }

app.post('/api/videos/upload', async (req, reply) => {
  let videoId, savedPath, originalName, fileSize;

  try {
    videoId = uuidv4();
    const destDir = path.join(UPLOADS_DIR, videoId);
    await fsp.mkdir(destDir, { recursive: true });

    let renditionsRequested = ['360p', '480p', '720p', '1080p'];

    const parts = req.parts();
    for await (const part of parts) {
      if (part.type === 'file' && part.fieldname === 'file') {
        originalName = part.filename;
        const ext = path.extname(originalName) || '.mp4';
        savedPath = path.join(destDir, `source${ext}`);
        await pipeline(part.file, fs.createWriteStream(savedPath));
        const stat = await fsp.stat(savedPath);
        fileSize = stat.size;
      } else if (part.type === 'field' && part.fieldname === 'renditions') {
        renditionsRequested = part.value.split(',').map(r => r.trim()).filter(Boolean);
      }
    }

    if (!savedPath) {
      return reply.status(400).send({ error: 'No file uploaded' });
    }

    // Persist to DB
    await db.query(
      `INSERT INTO videos (id, original_name, file_path, file_size, status, renditions_requested, created_at)
       VALUES ($1, $2, $3, $4, 'uploaded', $5, NOW())`,
      [videoId, originalName, savedPath, fileSize, JSON.stringify(renditionsRequested)]
    );

    // Enqueue transcode job
    const hlsOutputDir = path.join(HLS_DIR, videoId);
    await fsp.mkdir(hlsOutputDir, { recursive: true });

    await transcodeQueue.add('transcode', {
      videoId,
      inputPath: savedPath,
      outputDir: hlsOutputDir,
      renditions: renditionsRequested,
    }, {
      jobId: videoId,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
    });

    // Update status to queued
    await db.query(`UPDATE videos SET status='queued' WHERE id=$1`, [videoId]);

    return reply.status(201).send({
      videoId,
      filename: originalName,
      size: fileSize,
      status: 'queued',
      renditions: renditionsRequested,
    });

  } catch (err) {
    app.log.error(err);
    // Cleanup on failure
    if (videoId) {
      const destDir = path.join(UPLOADS_DIR, videoId);
      fsp.rm(destDir, { recursive: true, force: true }).catch(() => {});
    }
    return reply.status(500).send({ error: err.message });
  }
});

// ─── List All Videos ──────────────────────────────────────────────────────────
// GET /api/videos

app.get('/api/videos', async (req, reply) => {
  const { rows } = await db.query(
    `SELECT id, original_name, file_size, status, renditions_requested, renditions_done, created_at, completed_at
     FROM videos ORDER BY created_at DESC LIMIT 50`
  );
  return rows.map(r => ({
    videoId: r.id,
    name: r.original_name,
    size: r.file_size,
    status: r.status,
    renditions: safeJsonParse(r.renditions_requested, []),
    renditionsDone: safeJsonParse(r.renditions_done, []),
    createdAt: r.created_at,
    completedAt: r.completed_at,
    streamUrl: r.status === 'complete'
      ? `${NGINX_HLS_URL}/hls/${r.id}/master.m3u8`
      : null,
  }));
});

// ─── Get Single Video ─────────────────────────────────────────────────────────
// GET /api/videos/:videoId

app.get('/api/videos/:videoId', async (req, reply) => {
  const { videoId } = req.params;
  const { rows } = await db.query(`SELECT * FROM videos WHERE id=$1`, [videoId]);
  if (!rows.length) return reply.status(404).send({ error: 'Not found' });

  const v = rows[0];
  return {
    videoId: v.id,
    name: v.original_name,
    size: v.file_size,
    status: v.status,
    renditions: safeJsonParse(v.renditions_requested, []),
    renditionsDone: safeJsonParse(v.renditions_done, []),
    sourceInfo: v.source_info ? safeJsonParse(v.source_info, null) : null,
    createdAt: v.created_at,
    completedAt: v.completed_at,
    streamUrl: v.status === 'complete'
      ? `${NGINX_HLS_URL}/hls/${v.id}/master.m3u8`
      : null,
    thumbnailUrl: v.status === 'complete'
      ? `${NGINX_HLS_URL}/hls/${v.id}/thumbnails/thumb0001.jpg`
      : null,
  };
});

// ─── Job Status ───────────────────────────────────────────────────────────────
// GET /api/videos/:videoId/status

app.get('/api/videos/:videoId/status', async (req, reply) => {
  const { videoId } = req.params;

  // Get from DB
  const { rows } = await db.query(
    `SELECT status, progress_json, error_msg FROM videos WHERE id=$1`, [videoId]
  );
  if (!rows.length) return reply.status(404).send({ error: 'Not found' });

  const v = rows[0];

  // Also check queue
  let queueState = null;
  try {
    const job = await transcodeQueue.getJob(videoId);
    if (job) {
      queueState = {
        state: await job.getState(),
        progress: job.progress,
        attempts: job.attemptsMade,
      };
    }
  } catch (_) {}

  return {
    videoId,
    status: v.status,
    progress: v.progress_json ? safeJsonParse(v.progress_json, null) : null,
    error: v.error_msg,
    queue: queueState,
  };
});

// ─── Delete Video ─────────────────────────────────────────────────────────────
// DELETE /api/videos/:videoId

app.delete('/api/videos/:videoId', async (req, reply) => {
  const { videoId } = req.params;
  const { rows } = await db.query(`SELECT id FROM videos WHERE id=$1`, [videoId]);
  if (!rows.length) return reply.status(404).send({ error: 'Not found' });

  // Remove files
  await fsp.rm(path.join(UPLOADS_DIR, videoId), { recursive: true, force: true });
  await fsp.rm(path.join(HLS_DIR, videoId), { recursive: true, force: true });

  // Remove from DB
  await db.query(`DELETE FROM videos WHERE id=$1`, [videoId]);

  return reply.status(204).send();
});

// ─── Start ────────────────────────────────────────────────────────────────────

const start = async () => {
  await ensureDirs();
  await app.listen({ port: PORT, host: '0.0.0.0' });
  app.log.info(`API listening on port ${PORT}`);
};

start().catch(err => {
  console.error(err);
  process.exit(1);
});
