CREATE TABLE IF NOT EXISTS video_publications (
  project_id BIGINT UNSIGNED NOT NULL,
  render_job_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  platform VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision INT UNSIGNED NOT NULL,
  draft_json MEDIUMTEXT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (project_id, render_job_id, platform),
  CONSTRAINT fk_video_publications_project FOREIGN KEY (project_id)
    REFERENCES video_projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
