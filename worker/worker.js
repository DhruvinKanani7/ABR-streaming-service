'use strict';

const { Worker } = require('bullmq');
const { Pool }   = require('pg');
const { VideoTranscoder, probeVideo, extractThumbnails } = require('./transcoder');

const REDIS_HOST   = process.env.REDIS_HOST || 'localhost';
const REDIS_PORT   = parseInt(process.env.REDIS_PORT || '6379');
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://streaming:streaming_dev@localhost:5432/streaming';
const JOB_CONCURRENCY = parseInt(process.env.JOB_CONCURRENCY || '1');
const RENDITION_CONCURRENCY = parseInt(process.env.RENDITION_CONCURRENCY || '2');

const db = new Pool({ connectionString: DATABASE_URL });

const QUEUE_NAME = 'video-transcoding';

async function dbUpdate(videoId, fields) {
  const keys   = Object.keys(fields);
  const values = Object.values(fields);
  const sets   = keys.map((k, i) => `${k}=$${i + 1}`).join(', ');
  await db.query(`UPDATE videos SET ${sets} WHERE id=$${keys.length + 1}`, [...values, videoId]);
}

// ─── Worker ───────────────────────────────────────────────────────────────────

const worker = new Worker(QUEUE_NAME, async (job) => {
  const { videoId, inputPath, outputDir, renditions } = job.data;

  console.log(`[worker] Starting job for ${videoId}`);

  try {
    // ── Phase 1: Probe ──────────────────────────────────────────────────────
    await dbUpdate(videoId, { status: 'probing', progress_json: JSON.stringify({ phase: 'probing', percent: 0 }) });
    await job.updateProgress({ phase: 'probing', percent: 0 });

    const sourceInfo = await probeVideo(inputPath);
    await dbUpdate(videoId, {
      status: 'transcoding',
      source_info: JSON.stringify(sourceInfo),
      progress_json: JSON.stringify({ phase: 'transcoding', percent: 0, renditions: {} }),
    });
    await job.updateProgress({ phase: 'transcoding', percent: 0 });

    // ── Phase 2: Transcode ──────────────────────────────────────────────────
    const transcoder = new VideoTranscoder({ concurrency: RENDITION_CONCURRENCY });
    const renditionProgress = {};

    transcoder.on('rendition:start', ({ renditionName }) => {
      console.log(`[worker] ${videoId}: starting ${renditionName}`);
    });

    transcoder.on('rendition:complete', ({ renditionName }) => {
      console.log(`[worker] ${videoId}: completed ${renditionName}`);
    });

    transcoder.on('rendition:error', ({ renditionName, error }) => {
      console.error(`[worker] ${videoId}: error in ${renditionName}: ${error}`);
    });

    const result = await transcoder.transcode({
      inputPath,
      outputDir,
      renditions,
      onProgress: async ({ renditionName, percent }) => {
        renditionProgress[renditionName] = percent;
        const total = Object.values(renditionProgress).reduce((a, b) => a + b, 0) / renditions.length;
        const prog = { phase: 'transcoding', percent: Math.round(total), renditions: { ...renditionProgress } };
        await job.updateProgress(prog);
        await dbUpdate(videoId, { progress_json: JSON.stringify(prog) });
      },
    });

    // ── Phase 3: Thumbnails ─────────────────────────────────────────────────
    await dbUpdate(videoId, { progress_json: JSON.stringify({ phase: 'thumbnails', percent: 95 }) });
    try {
      await extractThumbnails(inputPath, outputDir);
    } catch (e) {
      console.warn(`[worker] Thumbnail extraction failed (non-fatal): ${e.message}`);
    }

    // ── Phase 4: Mark Complete ──────────────────────────────────────────────
    const doneRenditions = result.renditions.filter(r => r.success).map(r => r.renditionName);
    await dbUpdate(videoId, {
      status: 'complete',
      renditions_done: JSON.stringify(doneRenditions),
      progress_json: JSON.stringify({ phase: 'complete', percent: 100 }),
      completed_at: new Date().toISOString(),
    });
    await job.updateProgress({ phase: 'complete', percent: 100 });

    console.log(`[worker] Job complete for ${videoId}. Renditions: ${doneRenditions.join(', ')}`);
    return { videoId, renditions: doneRenditions };

  } catch (err) {
    console.error(`[worker] Job failed for ${videoId}: ${err.message}`);
    await dbUpdate(videoId, {
      status: 'failed',
      error_msg: err.message,
      progress_json: JSON.stringify({ phase: 'failed', percent: 0 }),
    }).catch(() => {});
    throw err;
  }
}, {
  connection: { host: REDIS_HOST, port: REDIS_PORT, maxRetriesPerRequest: null },
  concurrency: JOB_CONCURRENCY,
});

worker.on('completed', job => console.log(`[worker] Job ${job.id} completed`));
worker.on('failed',    (job, err) => console.error(`[worker] Job ${job?.id} failed: ${err.message}`));

console.log(`[worker] Transcoding worker started. Concurrency=${JOB_CONCURRENCY}, Redis=${REDIS_HOST}:${REDIS_PORT}`);
