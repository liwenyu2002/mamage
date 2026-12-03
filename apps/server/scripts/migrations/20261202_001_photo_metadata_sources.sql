ALTER TABLE photos
  ADD COLUMN description_source ENUM('ai', 'editor') NULL,
  ADD COLUMN tags_source ENUM('ai', 'editor') NULL;
