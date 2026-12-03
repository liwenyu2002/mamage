-- Existing publications stay withdrawn if their source switches to another file or to video.
DROP TRIGGER IF EXISTS college_window_original_url_update;
CREATE TRIGGER college_window_original_url_update AFTER UPDATE ON photos FOR EACH ROW
UPDATE college_window_photos
   SET revoked_at = CURRENT_TIMESTAMP(3), revoke_reason = 'source_replaced'
 WHERE active_photo_id = NEW.id AND (
   NOT (CAST(OLD.url AS BINARY) <=> CAST(NEW.url AS BINARY))
   OR (original_url IS NOT NULL AND NOT (CAST(original_url AS BINARY) <=> CAST(NEW.url AS BINARY)))
   OR (NULLIF(TRIM(NEW.playback_url), '') IS NOT NULL
     AND TRIM(NEW.playback_url) NOT LIKE 'data:image/%'
     AND LOWER(SUBSTRING_INDEX(SUBSTRING_INDEX(TRIM(NEW.playback_url), '?', 1), '#', 1)) NOT REGEXP '[.](jpe?g|png|webp|gif|avif|heic|heif|bmp|tiff?|svg|ico|jxl|apng)$')
 );

-- Match the gallery's media classification for releases already active at upgrade.
UPDATE college_window_photos w JOIN photos p ON p.id = w.active_photo_id
   SET w.revoked_at = CURRENT_TIMESTAMP(3), w.revoke_reason = 'source_ineligible'
 WHERE (p.type = 'video' OR p.type LIKE 'video/%' OR p.type LIKE 'video-%' OR (NULLIF(TRIM(p.playback_url), '') IS NOT NULL
    AND TRIM(p.playback_url) NOT LIKE 'data:image/%'
    AND LOWER(SUBSTRING_INDEX(SUBSTRING_INDEX(TRIM(p.playback_url), '?', 1), '#', 1)) NOT REGEXP '[.](jpe?g|png|webp|gif|avif|heic|heif|bmp|tiff?|svg|ico|jxl|apng)$')
  OR LOWER(SUBSTRING_INDEX(SUBSTRING_INDEX(p.url, '?', 1), '#', 1)) REGEXP '[.](mp4|m4v|mov|webm|ogv|ogg|mkv|avi|mts|m2ts|3gp)$');
