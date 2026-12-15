'use client';

import { useEffect } from 'react';

export default function DashboardError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="card empty" role="alert">
      <h1>This page could not load</h1>
      <p className="narrow-col">
        Your saved reports are not affected. Check your connection, then try again.
      </p>
      <button className="btn" type="button" onClick={() => retry()}>
        Try again
      </button>
    </div>
  );
}
