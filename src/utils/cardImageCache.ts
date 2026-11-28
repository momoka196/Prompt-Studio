import { useEffect, useRef, useState } from 'react';
import { WorkflowCollectionCard } from '../types/studio';
import { loadCardImageBlob } from './storageCache';
import { createCompactThumbnailDataUrl } from './workflowLibrary';

const MAX_OBJECT_URL_CACHE = 16;
const MAX_THUMBNAIL_CACHE = 600;
const MAX_CONCURRENT_THUMB_JOBS = 3;

interface CacheEntry {
  url: string;
  version: number;
}

const urlCache = new Map<string, CacheEntry>();
const pendingLoads = new Map<string, Promise<string | null>>();

const thumbCache = new Map<string, CacheEntry>();
const pendingThumbLoads = new Map<string, Promise<string | null>>();

let activeThumbJobs = 0;
const thumbJobWaiters: Array<() => void> = [];

async function withThumbJobSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeThumbJobs >= MAX_CONCURRENT_THUMB_JOBS) {
    await new Promise<void>((resolve) => {
      thumbJobWaiters.push(resolve);
    });
  }
  activeThumbJobs += 1;
  try {
    return await task();
  } finally {
    activeThumbJobs = Math.max(0, activeThumbJobs - 1);
    const next = thumbJobWaiters.shift();
    if (next) next();
  }
}

function setCacheEntry(cardId: string, entry: CacheEntry): void {
  const existing = urlCache.get(cardId);
  if (existing && existing.url !== entry.url) {
    URL.revokeObjectURL(existing.url);
    urlCache.delete(cardId);
  }
  urlCache.set(cardId, entry);

  while (urlCache.size > MAX_OBJECT_URL_CACHE) {
    const oldestKey = urlCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = urlCache.get(oldestKey);
    urlCache.delete(oldestKey);
    if (oldest) {
      URL.revokeObjectURL(oldest.url);
    }
  }
}

function setThumbCacheEntry(cardId: string, entry: CacheEntry): void {
  if (thumbCache.has(cardId)) {
    thumbCache.delete(cardId);
  }
  thumbCache.set(cardId, entry);

  while (thumbCache.size > MAX_THUMBNAIL_CACHE) {
    const oldestKey = thumbCache.keys().next().value;
    if (!oldestKey) break;
    thumbCache.delete(oldestKey);
  }
}

export function getCachedCardImageUrl(card: WorkflowCollectionCard): string | null {
  if (card.originalImageDataUrl) return card.originalImageDataUrl;
  if (card.hasOriginalImageBlob) {
    const hit = urlCache.get(card.id);
    if (hit && hit.version === card.updatedAt) {
      urlCache.delete(card.id);
      urlCache.set(card.id, hit);
      return hit.url;
    }
    return null;
  }
  return card.thumbnailDataUrl || null;
}

export function getCachedCardThumbnailUrl(card: WorkflowCollectionCard): string | null {
  if (card.thumbnailDataUrl) return card.thumbnailDataUrl;
  const hit = thumbCache.get(card.id);
  if (hit && hit.version === card.updatedAt) {
    thumbCache.delete(card.id);
    thumbCache.set(card.id, hit);
    return hit.url;
  }
  if (card.originalImageDataUrl) return card.originalImageDataUrl;
  return null;
}

export async function loadAndCacheCardImageUrl(
  card: WorkflowCollectionCard
): Promise<string | null> {
  if (card.originalImageDataUrl) return card.originalImageDataUrl;
  if (!card.hasOriginalImageBlob) return card.thumbnailDataUrl || null;

  const hit = urlCache.get(card.id);
  if (hit && hit.version === card.updatedAt) {
    urlCache.delete(card.id);
    urlCache.set(card.id, hit);
    return hit.url;
  }

  const inflight = pendingLoads.get(card.id);
  if (inflight) return inflight;

  const promise = (async () => {
    try {
      const stored = await loadCardImageBlob(card.id);
      if (!stored) {
        return card.thumbnailDataUrl || null;
      }
      const objectUrl = URL.createObjectURL(stored.blob);
      setCacheEntry(card.id, { url: objectUrl, version: card.updatedAt });
      return objectUrl;
    } catch {
      return card.thumbnailDataUrl || null;
    } finally {
      pendingLoads.delete(card.id);
    }
  })();

  pendingLoads.set(card.id, promise);
  return promise;
}

export async function loadAndCacheCardThumbnailUrl(
  card: WorkflowCollectionCard
): Promise<{ url: string | null; generated: boolean }> {
  const immediate = getCachedCardThumbnailUrl(card);
  if (immediate) {
    return { url: immediate, generated: false };
  }
  if (!card.hasOriginalImageBlob) {
    return { url: null, generated: false };
  }

  const inflight = pendingThumbLoads.get(card.id);
  if (inflight) {
    const resolved = await inflight;
    return { url: resolved, generated: false };
  }

  let didGenerate = false;
  const promise = withThumbJobSlot(async () => {
    try {
      const stored = await loadCardImageBlob(card.id);
      if (!stored) return null;
      const compactUrl = await createCompactThumbnailDataUrl(stored.blob, 220);
      if (compactUrl) {
        didGenerate = true;
        setThumbCacheEntry(card.id, { url: compactUrl, version: card.updatedAt });
        return compactUrl;
      }
      // 极少数无法缩略图编码的格式才退回原图 ObjectURL
      const objectUrl = URL.createObjectURL(stored.blob);
      setCacheEntry(card.id, { url: objectUrl, version: card.updatedAt });
      return objectUrl;
    } catch {
      return null;
    } finally {
      pendingThumbLoads.delete(card.id);
    }
  });

  pendingThumbLoads.set(card.id, promise);
  const url = await promise;
  return { url, generated: didGenerate };
}

export function invalidateCardImageCache(cardIds: string[]): void {
  for (const id of cardIds) {
    const entry = urlCache.get(id);
    if (entry) {
      URL.revokeObjectURL(entry.url);
      urlCache.delete(id);
    }
    pendingLoads.delete(id);
    thumbCache.delete(id);
    pendingThumbLoads.delete(id);
  }
}

export function clearCardImageCache(): void {
  for (const entry of urlCache.values()) {
    URL.revokeObjectURL(entry.url);
  }
  urlCache.clear();
  pendingLoads.clear();
}

const DOCUMENT_ROOT_KEY = {};

interface SharedObserverEntry {
  observer: IntersectionObserver;
  callbacks: Map<Element, (isIntersecting: boolean) => void>;
}

const sharedObserverMap = new WeakMap<object, SharedObserverEntry>();

function getOrCreateSharedObserver(
  root: Element | null,
  rootMargin: string
): SharedObserverEntry | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  const key = root ?? DOCUMENT_ROOT_KEY;
  const existing = sharedObserverMap.get(key);
  if (existing) return existing;

  const callbacks = new Map<Element, (isIntersecting: boolean) => void>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const cb = callbacks.get(entry.target);
        if (cb) {
          cb(entry.isIntersecting);
        }
      }
    },
    {
      root,
      rootMargin,
      threshold: 0.01,
    }
  );
  const created = { observer, callbacks };
  sharedObserverMap.set(key, created);
  return created;
}

export function useLazyElementVisible(
  elementRef: React.RefObject<HTMLElement | null>,
  rootRef?: React.RefObject<HTMLElement | null>,
  enabled = true,
  rootMargin = '160px 0px'
): {
  isNearViewport: boolean;
  hasBeenVisible: boolean;
} {
  const [state, setState] = useState<{
    isNearViewport: boolean;
    hasBeenVisible: boolean;
  }>(() => {
    if (!enabled) return { isNearViewport: false, hasBeenVisible: false };
    if (typeof IntersectionObserver === 'undefined') {
      return { isNearViewport: true, hasBeenVisible: true };
    }
    return { isNearViewport: false, hasBeenVisible: false };
  });

  useEffect(() => {
    if (!enabled) {
      setState({ isNearViewport: false, hasBeenVisible: false });
      return;
    }
    const el = elementRef.current;
    if (!el) return;

    const rootEl = rootRef?.current ?? null;
    const shared = getOrCreateSharedObserver(rootEl, rootMargin);
    if (!shared) {
      setState({ isNearViewport: true, hasBeenVisible: true });
      return;
    }

    const handleIntersect = (intersecting: boolean) => {
      setState((prev) => {
        const nextNear = intersecting;
        const nextSeen = prev.hasBeenVisible || intersecting;
        if (prev.isNearViewport === nextNear && prev.hasBeenVisible === nextSeen) {
          return prev;
        }
        return { isNearViewport: nextNear, hasBeenVisible: nextSeen };
      });
    };

    shared.callbacks.set(el, handleIntersect);
    shared.observer.observe(el);

    return () => {
      shared.observer.unobserve(el);
      shared.callbacks.delete(el);
    };
  }, [elementRef, rootRef, enabled, rootMargin]);

  return state;
}

export interface UseCardThumbnailOptions {
  enabled?: boolean;
  shouldLoadAsync?: boolean;
  deferMs?: number;
  onBackfillThumbnail?: (cardId: string, thumbnailDataUrl: string) => void;
}

export function useCardThumbnailSrc(
  card: WorkflowCollectionCard | null,
  onBackfillOrOptions?:
    | ((cardId: string, thumbnailDataUrl: string) => void)
    | UseCardThumbnailOptions
): {
  src: string | null;
  loading: boolean;
} {
  const options: UseCardThumbnailOptions =
    typeof onBackfillOrOptions === 'function'
      ? { onBackfillThumbnail: onBackfillOrOptions }
      : onBackfillOrOptions ?? {};

  const enabled = options.enabled ?? true;
  const shouldLoadAsync = options.shouldLoadAsync ?? enabled;
  const deferMs = options.deferMs ?? 0;

  const backfillRef = useRef(options.onBackfillThumbnail);
  backfillRef.current = options.onBackfillThumbnail;

  const immediate = enabled && card ? getCachedCardThumbnailUrl(card) : null;
  const [asyncState, setAsyncState] = useState<{
    cardKey: string;
    src: string | null;
    loading: boolean;
  } | null>(null);

  const cardKey = card
    ? `${card.id}:${card.updatedAt}:${card.hasOriginalImageBlob ? 1 : 0}`
    : '';

  useEffect(() => {
    if (!enabled || !shouldLoadAsync || !card || immediate || !card.hasOriginalImageBlob) {
      return;
    }
    let cancelled = false;
    let timerId: number | null = null;

    const startLoad = () => {
      if (cancelled) return;
      setAsyncState((prev) =>
        prev && prev.cardKey === cardKey && prev.src
          ? prev
          : { cardKey, src: null, loading: true }
      );
      void loadAndCacheCardThumbnailUrl(card).then(({ url, generated }) => {
        if (cancelled) return;
        setAsyncState({ cardKey, src: url, loading: false });
        if (generated && url && url.startsWith('data:image/')) {
          backfillRef.current?.(card.id, url);
        }
      });
    };

    if (deferMs > 0) {
      timerId = window.setTimeout(startLoad, deferMs);
    } else {
      startLoad();
    }

    return () => {
      cancelled = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [
    enabled,
    shouldLoadAsync,
    deferMs,
    card?.id,
    card?.updatedAt,
    card?.hasOriginalImageBlob,
    cardKey,
    immediate,
  ]);

  if (!card || !enabled) return { src: null, loading: false };
  if (immediate) return { src: immediate, loading: false };
  if (!card.hasOriginalImageBlob) return { src: null, loading: false };
  if (asyncState && asyncState.cardKey === cardKey) {
    return { src: asyncState.src, loading: asyncState.loading };
  }
  return { src: null, loading: shouldLoadAsync };
}

export function useCardImageSrc(card: WorkflowCollectionCard | null): {
  src: string | null;
  loading: boolean;
} {
  const [src, setSrc] = useState<string | null>(() =>
    card ? getCachedCardImageUrl(card) : null
  );
  const [loading, setLoading] = useState<boolean>(() =>
    Boolean(card && card.hasOriginalImageBlob && !getCachedCardImageUrl(card))
  );

  useEffect(() => {
    if (!card) {
      setSrc(null);
      setLoading(false);
      return;
    }

    const immediate = getCachedCardImageUrl(card);
    if (immediate) {
      setSrc(immediate);
      setLoading(false);
      return;
    }

    if (!card.hasOriginalImageBlob) {
      setSrc(card.thumbnailDataUrl || null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    void loadAndCacheCardImageUrl(card).then((resolved) => {
      if (cancelled) return;
      setSrc(resolved);
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [card?.id, card?.updatedAt, card?.originalImageDataUrl, card?.hasOriginalImageBlob, card?.thumbnailDataUrl]);

  return { src, loading };
}

export function formatBytesCompact(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
