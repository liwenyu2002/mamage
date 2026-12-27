// Keep routes and editing capabilities in one place. Do not pull request or editor code into the app shell.
export const MEDIA_STUDIO_PLATFORMS = [
  { key: 'wechat_article', label: '推文', name: '公众号推文', task: '图文排版', path: '/function/wechat-composer', editor: 'wechat', defaultFor: ['campus'] },
  { key: 'xiaohongshu', label: '小红书', name: '小红书笔记', task: '封面与图序', path: '/function/xiaohongshu', editor: 'writer', defaultFor: ['campus'] },
  { key: 'press_release', label: '新闻稿', name: '新闻稿', task: '导语与图说', path: '/function/news', editor: 'writer' },
  { key: 'report_brief', label: '工作简报', name: '工作简报', task: '工作进展表', path: '/function/brief', editor: 'writer' },
  { key: 'weibo', label: '微博', name: '微博', task: '快讯与话题', path: '/function/weibo', editor: 'writer' },
  { key: 'video_editor', label: '视频剪辑', task: '剪辑与发布文案', path: '/function/video', editor: 'video' },
];

export const CHANNELS = MEDIA_STUDIO_PLATFORMS.filter(item => item.editor !== 'video');
export const isSocialChannel = key => key === 'xiaohongshu' || key === 'weibo';
