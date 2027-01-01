// Shared in-flight counters between daemon tick and task executor.
let running = 0;
const inflight = new Set<Promise<unknown>>();
export const getRunning = () => running;
export const setRunning = (n: number) => { running = n; };
export const track = <T,>(p: Promise<T>) => { inflight.add(p); void p.finally(() => inflight.delete(p)).catch(() => {}); return p; };
export const inflightCount = () => inflight.size;
export const waitInflight = () => Promise.allSettled([...inflight]);
