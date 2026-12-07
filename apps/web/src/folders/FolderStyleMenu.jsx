import React from 'react';
import { GlassTabs } from '../components/liquid-glass/glass-tabs';
import { FOLDER_STYLE_EVENT, folderStyleKey, readFolderStyle, writeFolderStyle } from '../services/folderStyleStore';
import './folderStyleMenu.css';

export function useFolderStyle(userId) {
  const subscribe = React.useCallback(listener => {
    const onStorage = event => { if (!event.key || event.key === folderStyleKey(userId)) listener(); };
    window.addEventListener(FOLDER_STYLE_EVENT, listener);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(FOLDER_STYLE_EVENT, listener);
      window.removeEventListener('storage', onStorage);
    };
  }, [userId]);
  const getSnapshot = React.useCallback(() => readFolderStyle(userId), [userId]);
  const value = React.useSyncExternalStore(subscribe, getSnapshot, () => 'glass');
  return [value, React.useCallback(style => writeFolderStyle(userId, style), [userId])];
}

const folderStyles = [{ value: 'glass', label: '玻璃堆叠' }, { value: 'classic', label: '经典分栏' }];

export default function FolderStyleMenu({ value, onChange }) {
  return <div className="folder-style-menu">
    <span aria-hidden="true">文件夹样式</span>
    <GlassTabs aria-label="文件夹样式" size="sm" value={value} onValueChange={onChange} options={folderStyles} />
  </div>;
}
