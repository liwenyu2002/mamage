import React from 'react';
import { Button } from './ui';
import AlbumDetailsFields from './AlbumDetailsFields';
import AlbumFormModal from './AlbumFormModal';
import { albumEditPayload } from './utils/albumMetadata';
import { eventDateKey } from './utils/projectCalendar';
import { updateProject } from './services/projectService';
import './CreateAlbumModal.css';

export default function EditAlbumModal({ album, headers, onClose, onSaved, saveProject = updateProject }) {
  const [title, setTitle] = React.useState(album.name || album.title || '');
  const [description, setDescription] = React.useState(album.description || '');
  const [eventDate, setEventDate] = React.useState(() => eventDateKey(album.eventDate));
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const pending = React.useRef(false);
  const alive = React.useRef(true);
  React.useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const save = async () => {
    if (pending.current || !title.trim()) return;
    pending.current = true; setSaving(true); setError('');
    const payload = albumEditPayload(album, { title, description, eventDate });
    try {
      const saved = await saveProject(album.id, payload, { headers });
      const date = eventDateKey(saved?.eventDate === undefined ? eventDate : saved.eventDate);
      const name = saved?.projectName || payload.projectName;
      if (alive.current) onSaved({ ...album, name, title: name,
        description: saved?.description ?? description.trim(), eventDate: date || null,
        year: (date || eventDateKey(album.createdAt)).slice(0, 4),
        updatedAt: saved?.updatedAt || new Date().toISOString() });
    } catch (failure) {
      let message = '保存失败，请稍后重试';
      try { message = JSON.parse(failure.body).message || message; } catch (_) { /* Keep a readable fallback. */ }
      if (alive.current) setError(message);
    } finally {
      pending.current = false;
      if (alive.current) setSaving(false);
    }
  };
  return <AlbumFormModal visible title="编辑相册" width={600} className="cam-modal"
    onCancel={() => { if (!pending.current) onClose(); }} closable={!saving} maskClosable={!saving}
    footer={<><Button disabled={saving} onClick={onClose}>取消</Button>
      <Button type="primary" loading={saving} disabled={!title.trim()} onClick={save}>保存相册</Button></>}>
    <form onSubmit={event => { event.preventDefault(); save(); }}>
      <AlbumDetailsFields title={title} onTitleChange={setTitle} description={description} onDescriptionChange={setDescription}
        eventDate={eventDate} onEventDateChange={setEventDate} showTags={false} disabled={saving} />
      {error && <p className="desktop-save-error" role="alert">{error}</p>}
    </form>
  </AlbumFormModal>;
}
