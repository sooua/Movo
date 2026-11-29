type Handler = (event: { payload: unknown }) => void;

const listeners = new Map<string, Set<Handler>>();

export function emit(event: string, payload?: unknown) {
  listeners.get(event)?.forEach((handler) => handler({ payload }));
}

export function listen(event: string, handler: Handler): Promise<() => void> {
  let set = listeners.get(event);
  if (!set) {
    set = new Set();
    listeners.set(event, set);
  }
  set.add(handler);
  return Promise.resolve(() => {
    set!.delete(handler);
  });
}
