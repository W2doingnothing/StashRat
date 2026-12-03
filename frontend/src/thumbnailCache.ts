let workers = 0;
const jobs: Array<() => void> = [];
export function enqueuePreview<T>(work: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const run = () => {
      workers++;
      work()
        .then(resolve, reject)
        .finally(() => {
          workers--;
          jobs.shift()?.();
        });
    };
    if (workers < 2) run();
    else jobs.push(run);
  });
}

// Keep recent bridge responses across views. The native disk cache is the cold path.
const images = new Map<string, string>();
const maxEncodedBytes = 32 * 1024 * 1024;
const maxEntries = 768;
let encodedBytes = 0;

export function peekThumbnail(key: string) {
  return images.get(key);
}
function forget(key: string) {
  encodedBytes -= images.get(key)?.length ?? 0;
  images.delete(key);
}
function remember(key: string, image: string) {
  forget(key);
  if (image.length > maxEncodedBytes) return;
  images.set(key, image);
  encodedBytes += image.length;
  while (encodedBytes > maxEncodedBytes || images.size > maxEntries)
    forget(images.keys().next().value!);
}

type Load = { interested: Set<() => boolean>; result: Promise<string | null> };
const pending = new Map<string, Load>();
export function loadThumbnail(key: string, interested: () => boolean, read: () => Promise<string | null>) {
  const cached = images.get(key);
  if (cached) {
    remember(key, cached);
    return Promise.resolve(cached);
  }
  const current = pending.get(key);
  if (current) {
    current.interested.add(interested);
    return current.result;
  }
  const readers = new Set([interested]);
  const result = enqueuePreview(async () => {
    if (!Array.from(readers).some(active => active())) return null;
    return read();
  }).then(image => {
    if (pending.get(key)?.result !== result) return null;
    if (image) remember(key, image);
    return image;
  }).finally(() => {
    if (pending.get(key)?.result === result) pending.delete(key);
  });
  pending.set(key, { result, interested: readers });
  return result;
}

type Reset = (key?: string) => void;
const resets = new Set<Reset>();
export function onThumbnailReset(reset: Reset) {
  resets.add(reset);
  return () => { resets.delete(reset); };
}
export function invalidateThumbnail(key?: string) {
  if (key === undefined) {
    images.clear();
    encodedBytes = 0;
    pending.clear();
  } else {
    for (const name of images.keys()) if (name.startsWith(key)) forget(name);
    for (const name of pending.keys()) if (name.startsWith(key)) pending.delete(name);
  }
  for (const reset of resets) reset(key);
}
