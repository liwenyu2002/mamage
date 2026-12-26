import React from 'react';
import { Button } from './ui';
import VideoEditorModal from './VideoEditorModal';

export default function VideoSourceReconnect({ name, options, onChoose }) {
  const [target, setTarget] = React.useState(() => options.length === 1 && options[0].compatible ? options[0].id : '');
  return <VideoEditorModal visible lockBackground title="选择如何导入视频" width={440} onCancel={() => onChoose(false)}
    footer={<>
      <Button onClick={() => onChoose(false)}>取消</Button>
      <Button onClick={() => onChoose(null)}>作为新素材</Button>
      <Button type="primary" disabled={!target} onClick={() => onChoose(target)}>重连缺失素材</Button>
    </>}>
    <div className="ve-reconnect-choice">
      <p>无法自动确认「{name}」是原文件。重连会让已有片段使用所选文件；作为新素材会保留原片段。</p>
      <label>缺失素材
        <select value={target} onChange={event => setTarget(event.target.value)}>
          <option value="">请选择缺失素材</option>
          {options.map(option => <option key={option.id} value={option.id} disabled={!option.compatible}>
            {option.label}{!option.compatible && ' · 所选文件时长不足'}
          </option>)}
        </select>
      </label>
    </div>
  </VideoEditorModal>;
}
