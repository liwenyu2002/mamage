import { readAlbumTags } from './photoTags';
import { eventDateKey } from './projectCalendar';

export function albumEditPayload(original, { title, description, eventDate, tags }) {
  const payload = { projectName: title.trim() };
  if (description.trim() !== String(original.description || '').trim()) payload.description = description.trim();
  const date = eventDateKey(eventDate);
  if (date !== eventDateKey(original.eventDate || original.date)) payload.eventDate = date || null;
  if (tags && JSON.stringify(tags) !== JSON.stringify(readAlbumTags(original))) payload.tags = tags;
  return payload;
}
