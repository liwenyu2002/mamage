-- Evidence stays private. A missing row is a normal text-only recommendation.
CREATE TABLE IF NOT EXISTS activity_web_photo_evidence (
  candidate_key CHAR(64) CHARACTER SET ascii NOT NULL PRIMARY KEY,
  photo_refs JSON NOT NULL,
  CONSTRAINT fk_activity_web_photo_candidate FOREIGN KEY (candidate_key)
    REFERENCES activity_web_candidates(candidate_key) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
