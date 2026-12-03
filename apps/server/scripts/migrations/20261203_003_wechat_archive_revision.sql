ALTER TABLE wechat_compositions
  ADD COLUMN edit_revision INT UNSIGNED NOT NULL DEFAULT 1,
  ADD COLUMN preview_meta JSON NULL,
  ADD COLUMN is_backup BOOLEAN NULL;
