// 防抖 + maxWait 强制落盘 + flush 供卸载时兜底
export function debounce<T extends (...a: any[]) => void>(fn: T, wait = 800, maxWait = 5000) {
  let t: any = null, mt: any = null;
  const run = (...a: any[]) => {
    if (t) { clearTimeout(t); t = null; }
    if (mt) { clearTimeout(mt); mt = null; }
    fn(...a);
  };
  const d = (...a: any[]) => {
    if (!mt) mt = setTimeout(() => run(...a), maxWait);
    if (t) clearTimeout(t);
    t = setTimeout(() => run(...a), wait);
  };
  d.flush = (...a: any[]) => run(...a);
  return d as T & { flush: (...a: any[]) => void };
}
