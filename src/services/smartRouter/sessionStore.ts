import type { SmartRoutingConfig } from './types';

export type SmartSessionPhase =
  | 'new'
  | 'design'
  | 'designed'
  | 'implementing';

export type SmartSession = {
  id: string;
  createdAt: number;
  lastActiveAt: number;
  phase: SmartSessionPhase;
  taskKey?: string;
  plan?: string;
  planVersion: number;
  designCalls: number;
  implementCalls: number;
  hiddenDesignCalls: number;
  failureCount: number;
  totalCostUSD: number;
};

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 1_000;

export class SmartSessionStore {
  private sessions = new Map<string, SmartSession>();
  private locks = new Map<string, Promise<void>>();

  private ttlMs(cfg?: SmartRoutingConfig): number {
    const seconds = cfg?.session?.ttlSeconds;
    return typeof seconds === 'number' && seconds > 0
      ? seconds * 1000
      : DEFAULT_TTL_MS;
  }

  private maxSessions(cfg?: SmartRoutingConfig): number {
    const max = cfg?.session?.maxSessions;
    return typeof max === 'number' && max > 0 ? max : DEFAULT_MAX_SESSIONS;
  }

  prune(now = Date.now(), cfg?: SmartRoutingConfig): void {
    const ttl = this.ttlMs(cfg);
    for (const [key, session] of this.sessions) {
      if (now - session.lastActiveAt > ttl) {
        this.sessions.delete(key);
      }
    }
  }

  private enforceMax(cfg?: SmartRoutingConfig): void {
    const max = this.maxSessions(cfg);
    while (this.sessions.size > max) {
      let oldestKey: string | null = null;
      let oldest = Number.POSITIVE_INFINITY;
      for (const [key, session] of this.sessions) {
        if (session.lastActiveAt < oldest) {
          oldest = session.lastActiveAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      this.sessions.delete(oldestKey);
    }
  }

  getOrCreate(key: string, cfg?: SmartRoutingConfig): SmartSession {
    const now = Date.now();
    this.prune(now, cfg);
    let session = this.sessions.get(key);
    if (session) {
      // Refresh insertion order so the LRU eviction is cheap and predictable.
      this.sessions.delete(key);
      session.lastActiveAt = now;
      this.sessions.set(key, session);
      return session;
    }

    session = {
      id: key,
      createdAt: now,
      lastActiveAt: now,
      phase: 'new',
      planVersion: 0,
      designCalls: 0,
      implementCalls: 0,
      hiddenDesignCalls: 0,
      failureCount: 0,
      totalCostUSD: 0,
    };
    this.sessions.set(key, session);
    this.enforceMax(cfg);
    return session;
  }

  get(key: string): SmartSession | undefined {
    return this.sessions.get(key);
  }

  delete(key: string): void {
    this.sessions.delete(key);
  }

  reset(): void {
    this.sessions.clear();
    this.locks.clear();
  }

  /**
   * Serialize work for one session so parallel tool-call requests cannot
   * trigger duplicate hidden design/planning calls at the same time.
   */
  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.locks.set(key, tail);

    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) {
        this.locks.delete(key);
      }
    }
  }
}

export const smartRouterSessions = new SmartSessionStore();
