/**
 * Where everything lives in the store (concept §6.3). File names are never part of a path: documents
 * are stored under their position in the job, so any name fits every store.
 */
export const paths = {
    jobs: 'jobs/',
    job: (jobId: string) => `jobs/${jobId}/job.json`,
    jobPrefix: (jobId: string) => `jobs/${jobId}/`,
    state: (jobId: string) => `jobs/${jobId}/state.json`,
    cancel: (jobId: string) => `jobs/${jobId}/cancel.json`,
    source: (jobId: string, index: number) => `jobs/${jobId}/sources/${index}`,
    result: (jobId: string, index: number, extension: string) => `jobs/${jobId}/documents/${index}.${extension}`,
    queue: 'queue/',
    /** Queue entries sort by creation, so the oldest job is taken first. */
    queueEntry: (createdAt: string, jobId: string) => `queue/${createdAt.replace(/[-:.TZ]/g, '')}-${jobId}`,
};

/** The job ID of a queue entry: what follows the digits of its creation time. */
export const jobIdOfQueueEntry = (path: string): string => path.slice(path.indexOf('-') + 1);
