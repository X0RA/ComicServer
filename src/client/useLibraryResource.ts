import { useEffect, useState } from 'react';
import type { AutoStatus } from '../shared/metadata';
import { adminFetch } from './adminFetch';
type Status = { automatic: AutoStatus | null; revision: string };

// One request chain per view. A cheap revision poll fetches the full library only on change.
export function useLibraryResource<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => {
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    let previous: string | null = null;
    // Keep the current list mounted while refreshing.
    const read = async (url: string) => {
      const response = await adminFetch(url, { signal: abort.signal, cache: 'no-cache' });
      if (!response.ok) throw new Error('Could not load the library');
      return response.json();
    };
    async function poll() {
      let running = false;
      try {
        const current = await read('/api/metadata?status') as Status;
        if (abort.signal.aborted) return;
        running = !!current.automatic?.running; setStatus(current);
        if (previous !== current.revision) {
          const result = await read(path) as T;
          if (abort.signal.aborted) return;
          setData(result); previous = current.revision;
        }
        setError('');
      } catch (error) { if (!abort.signal.aborted) setError((error as Error).message); }
      finally {
        if (!abort.signal.aborted) { setLoading(false); timer = setTimeout(() => void poll(), running ? 2000 : 5000); }
      }
    }
    void poll();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [path, refreshKey]);
  return { data, status, error, loading, refreshKey, refresh: () => setRefreshKey(value => value + 1) };
}
