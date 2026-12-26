import React from 'react';
import { sanitizeRawHtml } from './wechat/docModel';

export default function WechatMonitorOriginal({ blocks }) {
  const source = React.useMemo(() => {
    const safe = sanitizeRawHtml((blocks || []).join(''));
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data: ${location.origin}; style-src 'unsafe-inline'; base-uri ${location.origin}; form-action 'none'"><base href="${location.origin}/"><style>body{margin:16px auto;max-width:677px;overflow-wrap:anywhere;font:16px/1.8 sans-serif}img{max-width:100%;height:auto}</style></head><body>${safe}</body></html>`;
  }, [blocks]);
  return <iframe className="wxm-original" title="逆向文章预览" sandbox="" referrerPolicy="no-referrer" srcDoc={source} />;
}
