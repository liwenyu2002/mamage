-- Copies keep their logical origin after the source record is removed.
ALTER TABLE photos ADD COLUMN copy_origin_id INT UNSIGNED NULL;
