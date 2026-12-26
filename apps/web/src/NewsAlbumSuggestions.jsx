import React from 'react';
import { Button } from './ui';
import { newsAlbumDefaults } from './utils/newsPhotoSelection';
import { formatNewsDate, newsEventDate } from './utils/newsWriterState';

// An album may be created on a different day. Its name may also be an internal abbreviation.
export default function NewsAlbumSuggestions({ photos, form, setForm }) {
  const hints = newsAlbumDefaults(photos);
  const title = form.eventName || hints.eventName;
  const date = formatNewsDate(form.eventDate || hints.eventDate);
  if (!title && !date) return null;
  return <div className="news-event-context">
    {title && <div>
      <span>{form.eventName ? '活动' : '相册'}</span><strong>{title}</strong>
      {!form.eventName && <Button size="small" theme="borderless"
        onClick={() => setForm(previous => ({ ...previous, eventName: title }))}>用作活动名</Button>}
    </div>}
    {date && <div>
      <span>{form.eventDate ? '活动日期' : '相册日期'}</span><time dateTime={date}>{date}</time>
      {!form.eventDate && <Button size="small" theme="borderless"
        onClick={() => setForm(previous => ({ ...previous,
          eventDate: newsEventDate(date) }))}>用作活动日期</Button>}
    </div>}
  </div>;
}
