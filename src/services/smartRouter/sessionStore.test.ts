import { SmartSessionStore } from './sessionStore';

describe('SmartSessionStore', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('expires sessions after the configured TTL', () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const store = new SmartSessionStore();
    const cfg = { session: { ttlSeconds: 10 } };

    const first = store.getOrCreate('a', cfg);
    expect(store.get('a')).toBe(first);

    now += 11_000;
    const second = store.getOrCreate('a', cfg);
    expect(second).not.toBe(first);
    expect(second.planVersion).toBe(0);
  });

  it('evicts least recently active sessions above maxSessions', () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const store = new SmartSessionStore();
    const cfg = { session: { maxSessions: 2 } };

    store.getOrCreate('a', cfg);
    now += 10;
    store.getOrCreate('b', cfg);
    now += 10;
    store.getOrCreate('b', cfg);
    now += 10;
    store.getOrCreate('c', cfg);

    expect(store.get('a')).toBeUndefined();
    expect(store.get('b')).toBeDefined();
    expect(store.get('c')).toBeDefined();
  });

  it('serializes work per session key', async () => {
    const store = new SmartSessionStore();
    const order: string[] = [];
    const p1 = store.runExclusive('s', async () => {
      order.push('start-1');
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push('end-1');
      return 1;
    });
    const p2 = store.runExclusive('s', async () => {
      order.push('start-2');
      order.push('end-2');
      return 2;
    });
    await expect(Promise.all([p1, p2])).resolves.toEqual([1, 2]);
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });
});
