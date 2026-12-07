// src/index.jsx
import React from 'react';
import './ui/liquidGlassKit.css';
import './global.css';
import { createAppRoot } from './createAppRoot';
import './ui/navigation.css';
import App from './App';
import './ui/darkTheme.css';
const root = createAppRoot();

if (/^\/college-window-feed\/?$/.test(window.location.pathname)) {
  import(/* webpackChunkName: "college-window-feed" */'./CollegeWindowFeed').then(({ default: CollegeWindowFeed }) => {
    root.render(<CollegeWindowFeed />);
  });
} else if (/^\/share(?:\/|$)/.test(window.location.pathname)) {
  import(/* webpackChunkName: "public-share" */'./PublicSharePage').then(({ default: PublicSharePage }) => {
    root.render(<PublicSharePage />);
  });
} else if (process.env.NODE_ENV !== 'production' && window.location.pathname === '/__prototype/share-album') {
  import('./prototypes/ShareAlbumPrototype').then(({ default: ShareAlbumPrototype }) => {
    root.render(<ShareAlbumPrototype />);
  });
} else if (process.env.NODE_ENV !== 'production' && window.location.pathname === '/__prototype/album-form') {
  import('./prototypes/AlbumFormPrototype').then(({ default: AlbumFormPrototype }) => {
    root.render(<AlbumFormPrototype />);
  });
} else if (process.env.NODE_ENV !== 'production' && window.location.pathname === '/__prototype/album-collections') {
  import('./prototypes/AlbumCollectionsPrototype').then(({ default: AlbumCollectionsPrototype }) => {
    root.render(<AlbumCollectionsPrototype />);
  });
} else {
  root.render(<App />);
}
