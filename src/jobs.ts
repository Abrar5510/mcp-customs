// Inspections queued from the web app: a few at a time, each with a live list of steps for SSE.
import { randomBytes } from 'node:crypto';
import type { TimelineStep } from './inspect.ts';
import type { InspectSpec } from './targets.ts';

export type JobState = 'queued' | 'running' | 'done' | 'failed';
export type Job = {
  id: string; target: string; state: JobState; steps: TimelineStep[];
  reportId?: string; verdict?: string; error?: string; listeners: Set<() => void>;
};
export type PublicJob = Omit<Job, 'listeners'>;

export const JOB_LIMITS = {
  running: 2,
  queued: 10,
  kept: 200, // finished jobs kept in memory for late viewers
  keepMs: 30 * 60_000,
  timeoutMs: 8 * 60_000, // runner (5 min) + sandbox create/destroy + planner
  listenersPerJob: 20,
};

export const isFinished = (j: Job) => j.state === 'done' || j.state === 'failed';
export const publicJob = ({ listeners: _l, ...rest }: Job): PublicJob => rest;

/** Rejects when `p` takes longer than `ms`. The work itself keeps running; sandboxes end at their own TTL. */
export async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`inspection took longer than ${ms / 60_000} minutes`)), ms);
    timer.unref(); // the inspection itself keeps the process alive; the timer alone must not
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createJobQueue(inspectSpec: InspectSpec, limits = JOB_LIMITS) {
  const jobs = new Map<string, Job>();
  const queue: Job[] = [];
  let running = 0;

  const notify = (job: Job) => job.listeners.forEach((l) => l());

  function forgetLater(job: Job): void {
    setTimeout(() => jobs.delete(job.id), limits.keepMs).unref();
  }

  async function run(job: Job): Promise<void> {
    job.state = 'running';
    const push = (step: TimelineStep) => { job.steps.push(step); notify(job); };
    push({ t: Date.now(), step: 'started', detail: job.target });
    try {
      const report = await withTimeout(inspectSpec(job.target, push), limits.timeoutMs);
      Object.assign(job, { state: 'done', reportId: report.id, verdict: report.verdict });
    } catch (e) {
      console.error(`inspection ${job.id} (${job.target}) failed:`, e);
      Object.assign(job, { state: 'failed', error: e instanceof Error ? e.message.slice(0, 500) : 'inspection failed' });
    } finally {
      notify(job);
      forgetLater(job);
    }
  }

  function pump(): void {
    while (running < limits.running && queue.length) {
      const job = queue.shift()!;
      running++;
      run(job).finally(() => { running--; pump(); });
    }
  }

  return {
    /** Queues an inspection, or returns null when the queue or the job table is full. */
    submit(target: string): Job | null {
      if (queue.length >= limits.queued || jobs.size >= limits.kept) return null;
      const job: Job = { id: randomBytes(6).toString('hex'), target, state: 'queued', steps: [], listeners: new Set() };
      jobs.set(job.id, job);
      queue.push(job);
      pump();
      return job;
    },
    get: (id: string) => jobs.get(id),
    stats: () => ({ running, queued: queue.length, kept: jobs.size }),
  };
}

export type JobQueue = ReturnType<typeof createJobQueue>;
