import React from 'react';
import { IconShare } from './ui/icons';
import './albumSharingStatus.css';

export default function SharingStatusLine({ label, children }) {
  return children ? <div className="album-sharing-status" role="status" aria-label={label}>
    <IconShare aria-hidden="true" /><span>{children}</span>
  </div> : null;
}
