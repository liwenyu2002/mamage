import { lazy } from 'react';

// Share React's resolved component as well as the chunk across studio routes.
const preload = () => import(/* webpackChunkName: "ai-news-writer" */ './AiNewsWriter.jsx');
export default Object.assign(lazy(preload), { preload });
