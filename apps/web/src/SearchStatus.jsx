import React from 'react';
import { Button } from './ui';
import './searchFeedback.css';

export function SearchFailure({ error, onRetry }) {
  if (!error) return null;
  return <div className="photo-search-error" role="alert"><span>{error.message}</span>
    <Button size="small" onClick={onRetry}>重试</Button>
  </div>;
}

export function SearchSkeleton({ count = 8, square = false }) {
  return <div className={`search-skeleton${square ? ' is-square' : ''}`} aria-hidden="true">
    {Array.from({ length: count }, (_, index) => <div className="search-skeleton__tile" key={index} />)}
  </div>;
}

// The owning page starts the data request immediately. Only the result cards
// and their controls need to download when the user actually searches.
const Results = React.lazy(() => import(/* webpackChunkName: "photo-search-results" */'./PhotoSearchResults'));

export function PhotoSearchResults(props) {
  return <React.Suspense fallback={<SearchSkeleton count={props.scoped ? 8 : 4} />}>
    <Results {...props} />
  </React.Suspense>;
}
