import { watch } from 'node:fs';

// Final names appear after downloads/splits publish; hidden staging files are ignored.
export function watchCatalogChanges(root: string, changed: () => void, onError: () => void, delay = 500) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watcher = watch(root, { recursive: true }, (_event, filename) => {
    if (filename?.split(/[\\/]/).some(segment => segment.startsWith('.'))) return;
    clearTimeout(timer);
    timer = setTimeout(changed, delay);
  });
  watcher.on('error', onError);
  return () => { clearTimeout(timer); watcher.close(); };
}
