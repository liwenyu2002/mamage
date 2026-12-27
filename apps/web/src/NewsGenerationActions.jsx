import React from 'react';
import { Button } from './ui';
import { IconSparkleAI } from './ui/icons';
import { CHANNELS } from './utils/mediaPlatforms';

// An editor can keep working on a sibling while excluding it from the next
// batch. Show exactly which drafts a click will generate in that situation.
export default function NewsGenerationActions({ selected, current, matrix, waiting, reviewing,
  submitting, generating, disabled, preserve, hasManuscript, rewrite, onGenerate, onInclude, secondary }) {
  if (waiting && !generating) return <div className="news-primary-submit">
    <Button className="news-generate-button" type="primary" onClick={() => onGenerate()} disabled={reviewing}>
      先处理「{waiting.name}」待选稿
    </Button>
  </div>;
  const outside = current && !selected.includes(current.key);
  const single = matrix && selected.length > 1 && current && !outside;
  const label = () => {
    if (submitting) return '正在提交';
    if (generating) return '后台生成中';
    if (single) return '只生成' + current.name;
    if (outside && selected.length === 1) return '仅生成' + CHANNELS.find(ch => ch.key === selected[0])?.name;
    if (outside) return '生成所选 ' + selected.length + ' 份';
    if (preserve) return '保留手稿，另生成一版';
    if (hasManuscript) return '重新生成';
    return rewrite ? '润色稿件' : '生成初稿';
  };
  return <div className="news-primary-submit">
    <Button className="news-generate-button" type={secondary ? 'default' : 'primary'} icon={<IconSparkleAI />}
      onClick={() => onGenerate(single ? [current.key] : selected)} disabled={disabled}>
      {label()}
    </Button>
    {single && !generating && <Button theme="borderless" onClick={() => onGenerate()}
      disabled={disabled}>重新生成所选 {selected.length} 份</Button>}
    {outside && !generating && onInclude && <Button theme="borderless" onClick={() => onInclude(current.key)}>
      将{current.name}加入本次出稿
    </Button>}
  </div>;
}
