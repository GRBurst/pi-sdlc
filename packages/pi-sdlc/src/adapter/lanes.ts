// The dual-lane scheduler (Package 2A spec §2.4, §3.1): `local` and `cloud` are independent semaphores. A full `local`
// lane dispatches the shortest priority first (one slow machine: short work first), a full `cloud` lane in arrival order.
// A waiter is resumed only by resolving its promise, and `fn` is called only from its own `run()`: pew reads path and
// worktree from the async context, which would be the releasing run's if the release called `fn`.
import { MAX_CONCURRENCY } from "../core/config.ts";
import type { ConcurrencyConfig } from "../core/config.ts";

export type LaneKind = "local" | "cloud";

export interface LaneAcquireOptions {
  readonly lane: LaneKind;
  readonly key: string;
  /** `local` only: smaller runs earlier; absent or not finite runs last. */
  readonly priority?: number;
  /** Ends the wait for a slot; once `fn` runs, stopping it is up to `fn`. */
  readonly signal?: AbortSignal;
}

export interface LaneStats {
  readonly active: number;
  readonly queued: number;
  readonly limit: number;
}

export interface LaneScheduler {
  run<T>(opts: LaneAcquireOptions, fn: () => Promise<T>): Promise<T>;
  stats(): { readonly local: LaneStats; readonly cloud: LaneStats };
}

interface Waiter {
  readonly key: string;
  readonly priority: number;
  /** Hands the slot over. */
  grant(): void;
}

/** Whether `a` runs before `b`, which arrived earlier. */
type Overtakes = (a: Waiter, b: Waiter) => boolean;

const firstComeFirstServed: Overtakes = () => false;
const shortestFirst: Overtakes = (a, b) =>
  a.priority !== b.priority ? a.priority < b.priority : a.key < b.key; // code units, not localeCompare: same order everywhere

const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new Error("aborted");

class Lane {
  readonly #limit: number;
  readonly #overtakes: Overtakes;
  #active = 0;
  /** In arrival order. */
  readonly #queue: Waiter[] = [];

  constructor(limit: number, overtakes: Overtakes) {
    this.#limit = limit;
    this.#overtakes = overtakes;
  }

  stats(): LaneStats {
    return { active: this.#active, queued: this.#queue.length, limit: this.#limit };
  }

  async run<T>(opts: LaneAcquireOptions, fn: () => Promise<T>): Promise<T> {
    if (opts.signal?.aborted) throw abortReason(opts.signal);
    if (this.#active < this.#limit) this.#active++;
    else await this.#slot(opts);
    try {
      return await fn();
    } finally {
      this.#release();
    }
  }

  #slot({ key, priority, signal }: LaneAcquireOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        key,
        priority: priority !== undefined && Number.isFinite(priority) ? priority : Number.POSITIVE_INFINITY,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = (): void => {
        this.#queue.splice(this.#queue.indexOf(waiter), 1);
        reject(signal && abortReason(signal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#queue.push(waiter);
    });
  }

  /** The slot goes straight to the next waiter: `active` stays, so no `run()` in between can take it. */
  #release(): void {
    if (this.#queue.length === 0) {
      this.#active--;
      return;
    }
    const next = this.#queue.reduce((best, waiter) => (this.#overtakes(waiter, best) ? waiter : best));
    this.#queue.splice(this.#queue.indexOf(next), 1);
    next.grant();
  }
}

function checkLimits({ local, cloud }: ConcurrencyConfig): void {
  for (const [lane, limit] of Object.entries({ local, cloud })) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CONCURRENCY) {
      throw new RangeError(`lane limit ${lane} must be an integer in 1..${MAX_CONCURRENCY} (is ${limit})`);
    }
  }
  if (local + cloud > MAX_CONCURRENCY) {
    throw new RangeError(`lane limits: local + cloud must be at most ${MAX_CONCURRENCY} (is ${local + cloud})`);
  }
}

export function createLaneScheduler(limits: ConcurrencyConfig): LaneScheduler {
  checkLimits(limits);
  const lanes: Record<LaneKind, Lane> = {
    local: new Lane(limits.local, shortestFirst),
    cloud: new Lane(limits.cloud, firstComeFirstServed),
  };
  return {
    run: (opts, fn) => lanes[opts.lane].run(opts, fn),
    stats: () => ({ local: lanes.local.stats(), cloud: lanes.cloud.stats() }),
  };
}
