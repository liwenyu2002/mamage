import React from 'react';
import { Button, Modal } from './ui';
import { socialCaption } from './NewsSocialPhotos';
import PhotoImage from './PhotoImage';
import { NewsPhotoPicker } from './newsDialogs';
import { getMediaThumbnail } from './utils/photoMedia';
import { restoreManuscriptCaptions } from './utils/manuscriptHandoff';
import { repairXhsPages } from './utils/xhsPageEdits.mjs';
import './NewsSocialRecovery.css';

export default function NewsSocialRecovery({ note, ...props }) {
  if (note.xhsPagesInvalid || note.xhsPages) return <MissingPages note={note} {...props} />;
  return <MissingPhotos key={JSON.stringify([note.missingPhotoIds, note.missingPhotoPositions, note.photos.map(p => p.id)])}
    note={note} {...props} />;
}

function MissingPages({ note, onChange }) {
  const [confirm, setConfirm] = React.useState(false);
  const pages = note.xhsPages && repairXhsPages(note.xhsPages, note.missingPhotoIds);
  return <section className="news-note-images news-note-missing" aria-label="待核对配图">
    <p role="alert">{pages ? '有图库原图缺失，暂时无法打包。' : '未能恢复图页顺序，已暂停打包以免漏图。'}仍可复制文案。</p>
    {onChange && <Button size="small" onClick={() => setConfirm(true)}>{pages ? '移除缺失原图' : '重新配图'}</Button>}
    {confirm && <Modal visible lockBackground width={400} title="确认更新配图？"
      cancelText="取消" okText={pages ? '移除缺失原图' : '清空配图'}
      onCancel={() => setConfirm(false)} onOk={() => onChange({ photos: pages ? note.photos : [], xhsPages: pages || [] })}>
      {pages ? <p>保留图上文字和本机图片，移除缺失的原图和空白页。更新后共 {pages.length} 张，请重新核对封面和顺序。</p>
        : <p>将移除全部无法恢复的配图，只保留笔记文案。</p>}
    </Modal>}
  </section>;
}

function MissingPhotos({ note, workspaceId, materialPhotos, onChange }) {
  const [picking, setPicking] = React.useState(false);
  const [proposed, setProposed] = React.useState(null);
  const { photos, missingPhotoPositions: positions } = note;
  const slots = photos.slice();
  for (const position of positions) slots.splice(position - 1, 0, null);
  const missingCover = positions[0] === 1;
  const coverIndex = proposed?.length ? slots.findIndex(photo => photo?.id === proposed[0].id) : -1;
  return <section className="news-note-images news-note-missing" aria-label="待核对配图">
    <p role="alert">原第 {positions.join('、')} 张配图缺失。{missingCover && '原封面缺失，尚未更换。'}
      请{!onChange && '返回编辑页'}核对后再打包。仍可复制文案。</p>
    {onChange && <>
      <ol aria-label="原配图顺序">
        {slots.map((photo, i) => <li key={i}>
          {photo ? <PhotoImage src={getMediaThumbnail(photo)} loading="lazy" decoding="async"
            alt={socialCaption(photo) || '配图'} unavailable="无法预览" /> : '缺图'}
          <span>{i + 1}{i === 0 && ' 封面'}</span>
        </li>)}
      </ol>
      <div>
        <Button size="small" onClick={() => setPicking(true)}>重新选图</Button>
        <Button size="small" onClick={() => setProposed(photos)}>
          {photos.length ? `使用剩余 ${photos.length} 张` : '改为纯文字'}
        </Button>
      </div>
      {picking && <NewsPhotoPicker workspaceId={workspaceId} photos={photos} materialPhotos={materialPhotos}
        onClose={() => setPicking(false)} onConfirm={selected => {
          setPicking(false);
          setProposed(restoreManuscriptCaptions(selected, photos));
        }} />}
      {proposed && <Modal visible lockBackground width={400} title="确认更新配图？"
        cancelText="取消" okText={proposed.length ? '确认使用' : '确认清空配图'}
        onCancel={() => setProposed(null)} onOk={() => onChange({ photos: proposed })}>
        {proposed.length ? <>
          <p>将使用 {proposed.length} 张图，{coverIndex >= 0 ? `原第 ${coverIndex + 1} 张` : '下图'}将作为封面。未选中的原图位会移除。</p>
          <PhotoImage className="news-note-cover-confirm" src={getMediaThumbnail(proposed[0])}
            alt="待确认封面" unavailable="封面暂时无法预览，请核对原图。" />
        </> : <p>将移除全部原图位，仅保留文案。</p>}
      </Modal>}
    </>}
  </section>;
}
