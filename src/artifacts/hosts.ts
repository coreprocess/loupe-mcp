import { LoupeError } from '../core/errors.ts';

/**
 * Which artifact services Loupe talks to (concept §6.5). A link names its service itself, so only
 * links of a configured origin are used; everything else is refused before any request is sent.
 */
export interface ArtifactHost {
    /** The public origin that links carry. */
    origin: string;
    /** The origin Loupe calls: an internal address, or the public one. */
    address: string;
}

/** A checked link: the address Loupe calls, and the token that must not appear in any log or message. */
export interface ArtifactLink {
    base: string;
    token: string;
}

const ORIGIN = /^https?:\/\/[^/?#@\\\s]+\/?$/;
const LINK = /^(https?:\/\/[^/?#@\\\s]+)\/l\/([A-Za-z0-9]+)\/?$/;
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

const parseOrigin = (raw: string): URL => {
    if (!ORIGIN.test(raw) || !URL.canParse(raw)) {
        throw new Error(`'${raw}' is not an address of the form https://host[:port]`);
    }
    return new URL(raw);
};

/**
 * Parses the comma-separated list of services: `https://lighttable.example.com`, or
 * `https://lighttable.example.com=http://lighttable.internal:8080` to call another address than the
 * one in the links. Throws an `Error` that says what is wrong.
 */
export const parseArtifactHosts = (raw: string): ArtifactHost[] => {
    const hosts = raw.split(',').map((entry) => {
        const [first = '', second, ...rest] = entry.trim().split('=');
        if (rest.length > 0) throw new Error(`'${entry.trim()}' has more than one '='`);
        const url = parseOrigin(first.trim());
        if (url.protocol !== 'https:' && !LOOPBACK.test(url.hostname)) {
            throw new Error(`'${url.origin}' must use https; http is only allowed for localhost`);
        }
        return { origin: url.origin, address: second === undefined ? url.origin : parseOrigin(second.trim()).origin };
    });
    const repeated = hosts.find((host, index) => hosts.findIndex((other) => other.origin === host.origin) !== index);
    if (repeated) throw new Error(`'${repeated.origin}' is listed twice`);
    return hosts;
};

/** Checks a link and resolves it to the address to call. The message never repeats the link. */
export const resolveLink = (hosts: readonly ArtifactHost[], link: string): ArtifactLink => {
    const [, origin = '', token = ''] = LINK.exec(link.trim()) ?? [];
    const allowed = hosts.map((host) => `${host.origin}/l/<token>`).join(' or ');
    if (!token || !URL.canParse(origin)) {
        throw new LoupeError('invalid_argument', `This is not a link to an artifact; expected ${allowed}`);
    }
    const host = hosts.find((candidate) => candidate.origin === new URL(origin).origin);
    if (!host) throw new LoupeError('invalid_argument', `Links of this host are not accepted; expected ${allowed}`);
    return { base: `${host.address}/l/${token}`, token };
};
