import React from 'react';
import { Archive } from 'lucide-react';
import { Button, Toast } from './ui';
import storeTransferItems from './storeTransferItems';
import { captureStationDragScope, photoThumbnailTransferItem } from './utils/photoDrag';
import './PhotoStationButton.css';

const tapMediaQuery = '(max-width: 900px), (pointer: coarse)';
const hasTapAction = () => window.matchMedia?.(tapMediaQuery)?.matches ?? window.innerWidth <= 900;

function watchTapAction(change) {
  const query = window.matchMedia?.(tapMediaQuery);
  if (query?.addEventListener) {
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }
  if (query?.addListener) {
    query.addListener(change);
    return () => query.removeListener(change);
  }
  window.addEventListener('resize', change);
  return () => window.removeEventListener('resize', change);
}

export const usePhotoStationTap = () => React.useSyncExternalStore(watchTapAction, hasTapAction, () => false);

export default function PhotoStationButton({ photo, projectId, projectTitle, workspaceId, label, showText }) {
  return <Button className="photo-station-button" type="tertiary" theme="borderless"
    icon={<Archive />} aria-label={`存入中转站 · ${label}`} title="存入中转站"
    onClick={() => {
      if (!captureStationDragScope(workspaceId)) {
        Toast.warning('暂时无法确认中转站所属小组，请稍后重试');
        return;
      }
      const item = photoThumbnailTransferItem(photo, { projectId, projectTitle });
      if (item) void storeTransferItems([item]);
    }}>{showText ? '存入中转站' : null}</Button>;
}
