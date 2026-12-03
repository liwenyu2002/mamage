import React from 'react';
import { Select } from './ui';
import { ALBUM_TRANSFER_LIMIT } from '../../server/lib/editor_shared/albumTransferBatch.mjs';

export default function PhotoTransferBatchSelect({ count, label, start = '', onSelect, disabled }) {
  if (count <= ALBUM_TRANSFER_LIMIT) return null;
  return <Select style={{width: 'auto'}} aria-label={label} value={start} disabled={disabled}
    onChange={value => onSelect(Number(value))}>
    {start === '' && <option value="" disabled>按批选择</option>}
    {Array.from({ length: Math.ceil(count / ALBUM_TRANSFER_LIMIT) }, (_, i) => {
      const first = i * ALBUM_TRANSFER_LIMIT;
      const end = Math.min(count, first + ALBUM_TRANSFER_LIMIT);
      return <option key={first} value={first}>第 {first + 1}{end > first + 1 && `–${end}`} 张</option>;
    })}
  </Select>;
}
