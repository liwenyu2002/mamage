import React from 'react';
import { IconChevronRight } from '../ui/icons';

export default function FolderBreadcrumb({ path, onSelect, getDropProps, className, label = '当前位置', leaf, ancestorsOnly = false }) {
  const locations = [{ id: null, name: '小组空间' }, ...(ancestorsOnly ? path.slice(0, -1) : path)];
  return <nav className={`acp-location-trail ${className}`} aria-label={label}>
    <ol>
      {locations.map((folder, index) => {
        const current = !ancestorsOnly && !leaf && index === locations.length - 1;
        const dropProps = getDropProps(index ? folder : null);
        return <li key={folder.id || 'root'}>
          {index > 0 && <IconChevronRight aria-hidden="true" />}
          {current
            ? <span className="acp-path-current" aria-current="location" title={folder.name} {...dropProps}>{folder.name}</span>
            : <button type="button" onClick={() => onSelect(folder.id)} title={folder.name} {...dropProps}>{folder.name}</button>}
        </li>;
      })}
      {leaf && <li><IconChevronRight aria-hidden="true" /><span className="acp-path-current" aria-current="location">{leaf}</span></li>}
    </ol>
  </nav>;
}
