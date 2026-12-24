import type { SourceOrigin } from '../artifacts/types.ts';
import type { ErrorCode } from '../core/errors.ts';
import type { DocumentType } from '../documents/types.ts';
import type { DocumentErrorCode } from '../reading/errors.ts';
import type { PageMethod, Quality, ReadResult } from '../reading/types.ts';

/** Who called a tool. */
export interface Caller {
    oid: string;
    name?: string | undefined;
}

/** A document of a job. Its name is its path in the artifact. */
export interface JobFile {
    name: string;
    bytes: number;
    /** Known once the file is copied; `type` stays empty for a file of no accepted type. */
    sha256?: string;
    type?: DocumentType;
}

export interface JobRecord {
    jobId: string;
    source: SourceOrigin;
    quality: Quality;
    language?: string;
    pages?: string;
    createdAt: string;
    expiresAt: string;
    createdBy: string;
    queueEntry: string;
    files: JobFile[];
}

export type JobStatus = 'copying' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired';
export type DocumentStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** Where one page sits in a result file: its `<page>` element. */
export interface PageEntry {
    number: number;
    method: PageMethod;
    byteOffset: number;
    byteLength: number;
}

export interface DocumentState {
    status: DocumentStatus;
    format?: ReadResult['format'];
    pages?: PageEntry[];
    bytes?: number;
    sha256?: string;
    error?: { code: DocumentErrorCode; message: string };
    pagesDone?: number;
    pagesTotal?: number;
}

/** The job's state; `documents` lines up with the job record's files. Written only by the lease holder. */
export interface JobState {
    jobId: string;
    status: Exclude<JobStatus, 'expired'>;
    updatedAt: string;
    startedAt?: string;
    completedAt?: string;
    /** While the job is copying: how many documents are in Loupe's store. */
    copied?: number;
    /** Why the job failed as a whole: its documents could not be copied. */
    error?: { code: ErrorCode | 'interrupted' | 'timeout'; message: string };
    documents: DocumentState[];
}

export const FINAL_DOCUMENT_STATUSES: ReadonlySet<DocumentStatus> = new Set(['succeeded', 'failed', 'cancelled']);

const OPEN_JOB_STATUSES: ReadonlySet<JobStatus> = new Set(['copying', 'queued', 'running']);

export const isFinalJobStatus = (status: JobStatus): boolean => !OPEN_JOB_STATUSES.has(status);

/** Ends a job that never got to reading: as failed with an error, or as cancelled. */
export const endUnread = (state: JobState, error: JobState['error']): void => {
    const now = new Date().toISOString();
    state.status = error ? 'failed' : 'cancelled';
    state.updatedAt = now;
    state.completedAt = now;
    if (error) state.error = error;
    delete state.copied;
    for (const document of state.documents) if (document.status === 'queued') document.status = 'cancelled';
};
