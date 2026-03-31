-- ABR Streaming Service Database Schema

CREATE TABLE IF NOT EXISTS videos (
    id                  UUID PRIMARY KEY,
    original_name       TEXT NOT NULL,
    file_path           TEXT NOT NULL,
    file_size           BIGINT,
    status              TEXT NOT NULL DEFAULT 'uploaded',
    -- uploaded | queued | probing | transcoding | thumbnails | complete | failed
    renditions_requested JSONB DEFAULT '[]',
    renditions_done      JSONB DEFAULT '[]',
    source_info          JSONB,
    progress_json        JSONB,
    error_msg            TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_videos_status     ON videos(status);
CREATE INDEX IF NOT EXISTS idx_videos_created_at ON videos(created_at DESC);
