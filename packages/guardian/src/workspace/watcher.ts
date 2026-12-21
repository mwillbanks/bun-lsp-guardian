import { watch } from "node:fs";
import { ignored, isInput } from "./inventory";

type Schedule = (callback: () => void, delay: number) => () => void;
const schedule: Schedule = (callback, delay) => {
  const timer = setTimeout(callback, delay);
  return () => clearTimeout(timer);
};
export function debounce(callback: () => void, after: Schedule = schedule) {
  let cancel: (() => void) | undefined;
  return {
    schedule() {
      cancel?.();
      cancel = after(() => {
        cancel = undefined;
        callback();
      }, 45);
    },
    cancel() {
      cancel?.();
      cancel = undefined;
    },
  };
}

export function observeChanges(
  changed?: (file?: string) => boolean | void,
  tracked?: (file: string) => boolean,
) {
  let epoch = 0;
  return {
    get epoch() {
      return epoch;
    },
    notify(file?: string) {
      // Extensionless names may describe renamed directories. Reconciliation still
      // checks membership independently, including when an OS event is dropped.
      if (
        file &&
        !tracked?.(file) &&
        (ignored(file) ||
          (!isInput(file) && file.split(/[\\/]/).at(-1)!.includes(".")))
      )
        return;
      if (changed?.(file) === false) return;
      epoch++;
    },
  };
}
export function watchWorkspace(
  root: string,
  reconcile: () => void,
  changed?: (file?: string) => boolean | void,
  tracked?: (file: string) => boolean,
) {
  const pending = debounce(reconcile);
  const events = observeChanges(changed, tracked);
  const watcher = watch(root, { recursive: true }, (_, file) => {
    const before = events.epoch;
    events.notify(file ?? undefined);
    if (events.epoch !== before) pending.schedule();
  });
  watcher.on("error", () => {
    events.notify();
    pending.schedule();
  });
  return {
    ...pending,
    get epoch() {
      return events.epoch;
    },
    close() {
      pending.cancel();
      watcher.close();
    },
  };
}
