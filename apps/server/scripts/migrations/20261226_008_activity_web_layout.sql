-- Save the same verified page used for matching until an editor reviews it.
SET @ddl := IF(
  EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
    AND TABLE_NAME='activity_web_candidates' AND COLUMN_NAME='wechat_layout'),
  'SELECT 1',
  'ALTER TABLE activity_web_candidates ADD COLUMN wechat_layout MEDIUMTEXT NULL'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
