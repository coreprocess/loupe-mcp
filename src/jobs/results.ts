import { createHash } from 'node:crypto';
import { isArtifactPath } from '../artifacts/paths.ts';
import type { ReadResult } from '../reading/types.ts';
import type { DocumentState, JobRecord, JobState, JobStatus, PageEntry } from './model.ts';

/**
 * The result files and the overview an export adds to them (concept §2, §6.6). A result file holds one
 * `<page number="N">` element per page; the page index records each element's byte range, so a window
 * reads single pages.
 */

export const extensionOf = (format: ReadResult['format']): string => (format === 'markdown' ? 'md' : 'html');

const PAGE_OPEN = /^<page number="\d+">\n/;
const PAGE_CLOSE = /\n<\/page>\n*$/;

export const renderResult = (result: ReadResult): { body: Buffer; pages: PageEntry[]; sha256: string } => {
    const parts: Buffer[] = [];
    const pages: PageEntry[] = [];
    let offset = 0;
    for (const page of result.pages) {
        const element = Buffer.from(`<page number="${page.number}">\n${page.content}\n</page>\n\n`, 'utf8');
        pages.push({ number: page.number, method: page.method, byteOffset: offset, byteLength: element.length });
        parts.push(element);
        offset += element.length;
    }
    const body = Buffer.concat(parts);
    return { body, pages, sha256: createHash('sha256').update(body).digest('hex') };
};

/** The content of a `<page>` element. */
export const pageContent = (element: string): string => element.replace(PAGE_OPEN, '').replace(PAGE_CLOSE, '');

/** The overview's path in an export. */
export const OVERVIEW_PATH = 'manifest.json';

/** The folders above a path: `a` and `a/b` of `a/b/c`. */
const foldersAbove = (path: string): string[] => {
    const segments = path.split('/');
    return segments.slice(1).map((_, index) => segments.slice(0, index + 1).join('/'));
};

/**
 * The paths of the results in an export, in the order of the documents; undefined for a document without
 * one. It is `documents/`, the document's own path and the extension. The document's number replaces a
 * path that gets too long or was not valid, and one that is a folder of another result.
 */
export const resultPaths = (job: JobRecord, state: JobState): (string | undefined)[] => {
    const own = state.documents.map(({ status, format }, index) => {
        const name = job.files[index]?.name;
        return status === 'succeeded' && format && name ? `documents/${name}.${extensionOf(format)}` : undefined;
    });
    const folders = new Set(own.flatMap((path) => (path ? foldersAbove(path) : [])));
    return own.map((path, index) => {
        if (!path || (isArtifactPath(path) && !folders.has(path))) return path;
        return `documents-by-number/${index + 1}${path.slice(path.lastIndexOf('.'))}`;
    });
};

/** How many pages each method produced. */
export const methodCounts = (pages: PageEntry[]): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const page of pages) counts[page.method] = (counts[page.method] ?? 0) + 1;
    return counts;
};

export const jobStatusOf = (job: JobRecord, state: JobState, now = Date.now()): JobStatus =>
    now > Date.parse(job.expiresAt) ? 'expired' : state.status;

const overviewEntry = (job: JobRecord, document: DocumentState, index: number, path: string | undefined) => {
    const file = job.files[index];
    return {
        name: file?.name,
        status: document.status,
        type: file?.type,
        sourceBytes: file?.bytes,
        sourceSha256: file?.sha256,
        ...(path
            ? {
                  format: document.format,
                  path,
                  bytes: document.bytes,
                  sha256: document.sha256,
                  pages: document.pages,
              }
            : {}),
        ...(document.error ? { error: document.error } : {}),
    };
};

/** What an export holds: every document of the job, also those that failed, with the path of its result. */
export const overviewOf = (job: JobRecord, state: JobState, paths: readonly (string | undefined)[]) => ({
    version: 2,
    jobId: job.jobId,
    source: job.source,
    quality: job.quality,
    status: state.status,
    documents: state.documents.map((document, index) => overviewEntry(job, document, index, paths[index])),
    createdAt: job.createdAt,
    completedAt: state.completedAt,
});
