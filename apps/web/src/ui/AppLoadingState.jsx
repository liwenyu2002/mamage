import React from 'react';
import { HexLoader } from './index';
import './loading.css';

export default function AppLoadingState({ title = '正在加载', subtitle = '请稍候', compact = false }) {
  return (
    <div className={`app-loading-state${compact ? ' is-compact' : ''}`}>
      <HexLoader size={compact ? 46 : 60} className="app-loading-mark" />
      <div className="app-loading-title">{title}</div>
      {subtitle ? <div className="app-loading-subtitle">{subtitle}</div> : null}
    </div>);

}
