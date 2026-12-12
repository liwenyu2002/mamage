-- Photo uploads update projects.photo_ids. Avoid taking photo row locks when
-- the update cannot change the eligibility of an existing publication.
DELIMITER $$
CREATE TRIGGER IF NOT EXISTS college_window_project_access_update AFTER UPDATE ON projects FOR EACH ROW
BEGIN
  IF NOT (NEW.organization_id <=> OLD.organization_id)
    OR NOT (NEW.unit_id <=> OLD.unit_id)
    OR NOT (NEW.restricted_to_user_id <=> OLD.restricted_to_user_id)
    OR NOT (CAST(NEW.tags AS BINARY) <=> CAST(OLD.tags AS BINARY)) THEN
    UPDATE college_window_photos w JOIN photos p ON p.id = w.active_photo_id AND p.project_id = NEW.id
       SET w.revoked_at = CURRENT_TIMESTAMP(3), w.revoke_reason = 'album_ineligible'
     WHERE NEW.organization_id <> w.organization_id OR NOT (NEW.unit_id <=> w.unit_id)
        OR NEW.restricted_to_user_id IS NOT NULL
        OR COALESCE(NEW.tags, '') REGEXP '禁止外发|不得外发|仅限内部|仅内部|保密';
  END IF;
END$$
DELIMITER ;

-- Install the replacement before retiring the old trigger to keep revocations active.
DROP TRIGGER IF EXISTS college_window_project_update;
