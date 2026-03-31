'use strict';

const { spawn } = require('child_process');
const path = require('path');
const fsp = require('fs').promises;
const { EventEmitter } = require('events');

// ─── Rendition Ladder ─────────────────────────────────────────────────────────

const RENDITION_PROFILES = {
  '240p':    { resolution: '426x240',   videoBitrate: '300k',  maxRate: '450k',   bufSize: '600k',   audioBitrate: '64k',  fps: 24, codec: 'libx264', preset: 'fast',   profile: 'baseline', level: '3.0' },
  '360p':    { resolution: '640x360',   videoBitrate: '600k',  maxRate: '900k',   bufSize: '1200k',  audioBitrate: '96k',  fps: 24, codec: 'libx264', preset: 'fast',   profile: 'main',     level: '3.1' },
  '480p':    { resolution: '854x480',   videoBitrate: '1200k', maxRate: '1800k',  bufSize: '2400k',  audioBitrate: '128k', fps: 30, codec: 'libx264', preset: 'fast',   profile: 'main',     level: '3.1' },
  '720p':    { resolution: '1280x720',  videoBitrate: '2500k', maxRate: '3750k',  bufSize: '5000k',  audioBitrate: '128k', fps: 30, codec: 'libx264', preset: 'medium', profile: 'high',     level: '4.0' },
  '1080p':   { resolution: '1920x1080', videoBitrate: '5000k', maxRate: '7500k',  bufSize: '10000k', audioBitrate: '192k', fps: 30, codec: 'libx264', preset: 'medium', profile: 'high',     level: '4.1' },
  '1080p-60':{ resolution: '1920x1080', videoBitrate: '8000k', maxRate: '12000k', bufSize: '16000k', audioBitrate: '192k', fps: 60, codec: 'libx264', preset: 'medium', profile: 'high',     level: '4.2' },
};

const SEGMENT_DURATION = 6;

// ─── Probe ────────────────────────────────────────────────────────────────────

function probeVideo(inputPath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', [
      '-v', 'quiet', '-print_format', 'json',
      '-show_format', '-show_streams', inputPath,
    ]);
    let out = '';
    proc.stdout.on('data', d => out += d);
    proc.on('close', code => {
      if (code !== 0) return reject(new Error('ffprobe failed'));
      try {
        const data = JSON.parse(out);
        const vs = data.streams.find(s => s.codec_type === 'video');
        const as = data.streams.find(s => s.codec_type === 'audio');
        // Safe FPS evaluation
        let fps = 30;
        if (vs && vs.r_frame_rate) {
          const parts = vs.r_frame_rate.split('/');
          fps = parts.length === 2 ? parseInt(parts[0]) / parseInt(parts[1]) : parseFloat(parts[0]);
        }
        resolve({
          duration: parseFloat(data.format.duration) || 0,
          width: vs ? vs.width : 0,
          height: vs ? vs.height : 0,
          fps,
          videoCodec: vs ? vs.codec_name : 'unknown',
          audioCodec: as ? as.codec_name : 'unknown',
          bitrate: parseInt(data.format.bit_rate) || 0,
          size: parseInt(data.format.size) || 0,
        });
      } catch (e) { reject(e); }
    });
  });
}

// ─── Build FFmpeg Args ────────────────────────────────────────────────────────

function buildFFmpegArgs(inputPath, outputDir, renditionName, profile) {
  const renditionDir = path.join(outputDir, renditionName);
  const segPattern   = path.join(renditionDir, 'seg%05d.m4s');
  // FFmpeg expects an init *filename* here (not an absolute path).
  // If we pass an absolute path, ffmpeg will effectively "prefix" the playlist dir again.
  const initFile     = 'init.mp4';
  const playlistPath = path.join(renditionDir, 'index.m3u8');
  const kfInterval   = Math.round(profile.fps * SEGMENT_DURATION);
  const [w, h] = profile.resolution.split('x');

  const args = [
    '-i', inputPath, '-y',
    '-c:v', profile.codec,
    '-preset', profile.preset,
    '-profile:v', profile.profile,
    '-level', profile.level,
    '-b:v', profile.videoBitrate,
    '-maxrate', profile.maxRate,
    '-bufsize', profile.bufSize,
    // `pad` filter expects `pad=w:h:x:y:color` (NOT `pad=wxh:...`).
    '-vf', `scale=${profile.resolution}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`,
    '-r', String(profile.fps),
    '-g', String(kfInterval),
    '-keyint_min', String(kfInterval),
    '-sc_threshold', '0',
    '-c:a', 'aac',
    '-b:a', profile.audioBitrate,
    '-ar', '48000',
    '-ac', '2',
    '-f', 'hls',
    '-hls_time', String(SEGMENT_DURATION),
    '-hls_list_size', '0',
    '-hls_playlist_type', 'vod',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', initFile,
    '-hls_segment_filename', segPattern,
    '-hls_flags', 'independent_segments',
    playlistPath,
  ];

  return { args, playlistPath };
}

// ─── Transcoder Class ─────────────────────────────────────────────────────────

class VideoTranscoder extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.concurrency = opts.concurrency || 2;
  }

  async transcode({ inputPath, outputDir, renditions, onProgress }) {
    this.emit('probe:start');
    const sourceInfo = await probeVideo(inputPath);
    this.emit('probe:complete', sourceInfo);

    // Ensure the base output directory exists even if callers cleared it.
    await fsp.mkdir(outputDir, { recursive: true });

    // Only transcode renditions not wider than source
    const eligible = renditions.filter(name => {
      const p = RENDITION_PROFILES[name];
      if (!p) return false;
      const [w] = p.resolution.split('x').map(Number);
      return !sourceInfo.width || w <= sourceInfo.width;
    });

    this.emit('renditions:selected', eligible);

    // Create subdirs
    await Promise.all(eligible.map(name =>
      fsp.mkdir(path.join(outputDir, name), { recursive: true })
    ));

    const results = [];
    const queue   = [...eligible];

    const runWorker = async () => {
      while (queue.length > 0) {
        const renditionName = queue.shift();
        const profile = RENDITION_PROFILES[renditionName];
        this.emit('rendition:start', { renditionName });
        try {
          const playlist = await this._transcodeOne(
            inputPath, outputDir, renditionName, profile,
            sourceInfo.duration, (prog) => {
              onProgress && onProgress({ renditionName, ...prog });
              this.emit('rendition:progress', { renditionName, ...prog });
            }
          );
          results.push({ renditionName, playlistPath: playlist, success: true });
          this.emit('rendition:complete', { renditionName });
        } catch (err) {
          results.push({ renditionName, success: false, error: err.message });
          this.emit('rendition:error', { renditionName, error: err.message });
        }
      }
    };

    await Promise.all(Array.from({ length: this.concurrency }, runWorker));

    const successful = results.filter(r => r.success);
    if (!successful.length) {
      const firstErr = results.find(r => r.error)?.error || 'Unknown transcoding error';
      throw new Error(`All renditions failed. First error: ${firstErr}`);
    }

    const masterPath = await this._writeMasterPlaylist(outputDir, successful);
    this.emit('master:created', { masterPath });

    return { sourceInfo, renditions: results, masterPlaylistPath: masterPath };
  }

  _transcodeOne(inputPath, outputDir, renditionName, profile, duration, onProgress) {
    return new Promise((resolve, reject) => {
      const { args, playlistPath } = buildFFmpegArgs(inputPath, outputDir, renditionName, profile);
      const proc = spawn('ffmpeg', args);
      let stderr = '';

      proc.stderr.on('data', chunk => {
        stderr += chunk.toString();
        const m = stderr.match(/time=(\d+):(\d+):(\d+\.\d+)/);
        if (m && duration) {
          const t = parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3]);
          onProgress({ percent: Math.min(100, Math.round(t / duration * 100)), currentTime: t, duration });
        }
      });

      proc.on('close', code => {
        if (code === 0) resolve(playlistPath);
        else {
          const tail = stderr.split('\n').slice(-8).join('\n');
          reject(new Error(`FFmpeg [${renditionName}] exited ${code}: ${tail}`));
        }
      });

      proc.on('error', err => reject(new Error(`spawn FFmpeg: ${err.message}`)));
    });
  }

  async _writeMasterPlaylist(outputDir, completed) {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-INDEPENDENT-SEGMENTS', ''];
    for (const { renditionName } of completed) {
      const p = RENDITION_PROFILES[renditionName];
      const bw = (parseInt(p.videoBitrate) + parseInt(p.audioBitrate)) * 1000;
      lines.push(
        `#EXT-X-STREAM-INF:BANDWIDTH=${bw},RESOLUTION=${p.resolution},` +
        `CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=${p.fps},NAME="${renditionName}"`
      );
      lines.push(`${renditionName}/index.m3u8`);
      lines.push('');
    }
    const masterPath = path.join(outputDir, 'master.m3u8');
    await fsp.writeFile(masterPath, lines.join('\n'));
    return masterPath;
  }
}

// ─── Thumbnail Extractor ──────────────────────────────────────────────────────

async function extractThumbnails(inputPath, outputDir) {
  const thumbDir = path.join(outputDir, 'thumbnails');
  await fsp.mkdir(thumbDir, { recursive: true });

  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', [
      '-y', '-i', inputPath,
      '-vf', 'fps=1/30,scale=320:-1',
      '-q:v', '3',
      path.join(thumbDir, 'thumb%04d.jpg'),
    ]);
    proc.on('close', code => code === 0 ? resolve(thumbDir) : reject(new Error('Thumbnail failed')));
    proc.on('error', reject);
  });
}

module.exports = { VideoTranscoder, probeVideo, extractThumbnails, RENDITION_PROFILES, SEGMENT_DURATION };
