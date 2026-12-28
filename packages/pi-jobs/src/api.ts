import type { JobStatus } from "./background.ts";

export const JOBS_SNAPSHOT_EVENT = "pi-jobs:snapshot";
export const JOBS_REQUEST_EVENT = "pi-jobs:request";

export type JobListStatus = JobStatus | "interrupted";

export interface JobSummary {
  jobId: string;
  command: string;
  status: JobListStatus;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
}

export interface JobLog {
  command: string;
  status: JobListStatus;
  output: string;
}

export interface JobsSnapshot {
  jobs: readonly JobSummary[];
}

export type JobsRequest =
  | { kind: "list"; reply: (jobs: readonly JobSummary[]) => void }
  | { kind: "log"; jobId: string; reply: (log: JobLog | undefined) => void };
