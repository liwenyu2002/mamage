CREATE TABLE IF NOT EXISTS editor_creation_receipts (
  user_id INT UNSIGNED NOT NULL,
  editor_kind ENUM('wechat','video') NOT NULL,
  client_request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  unit_id INT UNSIGNED NULL,
  request_hash CHAR(64) CHARACTER SET ascii NOT NULL,
  receipt JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, editor_kind, client_request_id),
  CONSTRAINT fk_editor_creation_owner FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
