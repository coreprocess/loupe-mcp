import type { Readable } from 'node:stream';

/**
 * Loupe's own storage: copied documents, job state and results (concept §6.3). Paths are relative to the
 * store root and use `/` as separator. Implementations: local filesystem and Azure Blob Storage.
 */
export interface StoredObjectInfo {
    size: number;
    etag: string;
    lastModified: Date;
}

export interface ListedObject {
    path: string;
    size: number;
}

export interface Store {
    readonly kind: 'filesystem' | 'azureblob';
    init(): Promise<void>;
    put(path: string, body: Buffer | string, contentType: string): Promise<void>;
    /**
     * Replaces the object only while it is the version with this ETag, and returns the new one; undefined when it is
     * another version or gone.
     */
    replace(path: string, body: Buffer | string, contentType: string, etag: string): Promise<string | undefined>;
    /** Streams a body into an object; when the body fails, nothing becomes visible. */
    putStream(path: string, body: Readable, contentType: string): Promise<void>;
    get(path: string, signal?: AbortSignal): Promise<Buffer | undefined>;
    getRange(path: string, offset: number, length: number): Promise<Buffer>;
    head(path: string): Promise<StoredObjectInfo | undefined>;
    /** The objects under a prefix ending in `/`, at any depth, in lexicographic order. */
    list(prefix: string): AsyncIterable<ListedObject>;
    /** Deletes the object; a missing one is no error. */
    delete(path: string): Promise<void>;
    deletePrefix(prefix: string): Promise<void>;
    /** Takes a lease on an existing object; undefined when another holder has it or the object is gone. */
    acquireLease(path: string, seconds: number): Promise<string | undefined>;
    /** Extends the lease; false when it was lost. */
    renewLease(path: string, leaseId: string): Promise<boolean>;
    releaseLease(path: string, leaseId: string): Promise<void>;
    /** Deletes an object this holder has leased. */
    deleteLeased(path: string, leaseId: string): Promise<void>;
}

export const getJson = async <T>(store: Store, path: string, signal?: AbortSignal): Promise<T | undefined> => {
    const data = await store.get(path, signal);
    return data === undefined ? undefined : (JSON.parse(data.toString('utf8')) as T);
};

export const jsonBody = (value: unknown): string => `${JSON.stringify(value, null, 1)}\n`;

export const putJson = (store: Store, path: string, value: unknown): Promise<void> =>
    store.put(path, jsonBody(value), 'application/json');
