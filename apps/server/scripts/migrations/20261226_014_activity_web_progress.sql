-- Existing media starts at revision zero. New or changed media advances
-- independently of title, tags, recommendation state and description edits.
ALTER TABLE photos
  ADD COLUMN activity_media_version BIGINT UNSIGNED NOT NULL DEFAULT 0,
  ADD INDEX ix_photo_activity_media_version (project_id, activity_media_version);

ALTER TABLE activity_web_polls
  ADD COLUMN last_visual_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN last_visual_photo BIGINT UNSIGNED NOT NULL DEFAULT 0;

CREATE TRIGGER activity_web_media_insert BEFORE INSERT ON photos FOR EACH ROW
SET NEW.activity_media_version = GREATEST(NEW.activity_media_version, FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000));

CREATE TRIGGER activity_web_media_update BEFORE UPDATE ON photos FOR EACH ROW
SET NEW.activity_media_version = CASE WHEN
  NOT (CAST(NEW.url AS BINARY) <=> CAST(OLD.url AS BINARY))
  OR NOT (CAST(NEW.thumb_url AS BINARY) <=> CAST(OLD.thumb_url AS BINARY))
  OR NOT (NEW.project_id <=> OLD.project_id)
  OR NOT (NEW.organization_id <=> OLD.organization_id)
  OR NOT (NEW.unit_id <=> OLD.unit_id)
  OR NOT (NEW.timeline_section_id <=> OLD.timeline_section_id)
  OR NOT ((COALESCE(NEW.type,'') IN ('','normal','cover','photo','image') OR NEW.type LIKE 'image/%')
    <=> (COALESCE(OLD.type,'') IN ('','normal','cover','photo','image') OR OLD.type LIKE 'image/%'))
  OR NOT (CAST(NEW.playback_url AS BINARY) <=> CAST(OLD.playback_url AS BINARY))
  THEN GREATEST(OLD.activity_media_version+1,FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000))
  ELSE NEW.activity_media_version END;
