-- Optional, sanitized WeChat presentation. Search and matching still use plain_text and blocks.
SET @ddl := IF(
  EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
    AND TABLE_NAME='activity_article_archives' AND COLUMN_NAME='wechat_layout'),
  'SELECT 1',
  'ALTER TABLE activity_article_archives ADD COLUMN wechat_layout MEDIUMTEXT NULL'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
