import React from 'react';
import { Button } from './ui';
import FaceThumbnail from './FaceThumbnail';
import './PersonFaceReview.css';

function FaceReviewEvidence({ face, onClose }) {
  const dialog = React.useRef(null);
  const titleId = React.useId();
  const [failed, setFailed] = React.useState(false);
  React.useLayoutEffect(() => {
    if (!dialog.current.open) dialog.current.showModal();
  }, []);

  const region = face.thumbnailRegion;
  const hasRegion = region?.width > 0 && region?.height > 0;
  const hasCrop = hasRegion || face.avatarDataUrl;
  const marker = hasRegion && {
    left: `${100 * region.left}%`,
    top: `${100 * region.top}%`,
    width: `${100 * region.width}%`,
    height: `${100 * region.height}%`
  };
  return <dialog ref={dialog} className="face-review-evidence" aria-labelledby={titleId} onClose={onClose}>
    <header>
      <div>
        <h3 id={titleId}>{face.photoTitle || `照片 ${face.photoId}`}</h3>
        {face.projectName && <div className="face-review-muted">{face.projectName}</div>}
      </div>
      <form method="dialog"><Button size="small" htmlType="submit" theme="light">返回核对</Button></form>
    </header>
    <div className="face-review-evidence-images">
      {hasCrop && <figure className="face-review-evidence-crop">
        <FaceThumbnail face={face} />
        <figcaption>人脸裁图</figcaption>
      </figure>}
      <figure className="face-review-evidence-photo">
        {failed ? <div role="status">来源照片暂不可用</div> : <div className="face-review-evidence-source">
          <img src={face.thumbUrl} alt="来源照片" onError={() => setFailed(true)} />
          {marker && <span style={marker} aria-hidden="true" />}
        </div>}
        <figcaption>来源照片{!hasRegion && ' · 无人脸位置'}</figcaption>
      </figure>
    </div>
  </dialog>;
}

export default function PersonFaceReview({ stage, name, referenceFace, children }) {
  const [evidence, setEvidence] = React.useState(null);
  const heading = React.useRef(null);
  React.useLayoutEffect(() => {
    heading.current.focus();
  }, [stage]);
  const preview = stage === 'preview';
  return <section className={`person-split face-review face-review--${stage}`} aria-label="人脸归属核对">
    <header className="face-review-header">
      <div>
        <h2 className="person-split-title" ref={heading} tabIndex={-1}>{preview ? '拆分预览' : '勾选认错的脸'}</h2>
        <p className="person-split-sub">{preview ? '点头像调整归属，点图片图标看来源' : '可多选，点图片图标看来源'}</p>
      </div>
      <div className="face-review-reference">
        <span className="face-review-reference-image"><FaceThumbnail face={referenceFace} /></span>
        <span><small className="face-review-muted">原人物</small><strong>{name}</strong></span>
      </div>
    </header>
    {children(setEvidence)}
    {evidence && <FaceReviewEvidence face={evidence} onClose={() => setEvidence(null)} />}
  </section>;
}
