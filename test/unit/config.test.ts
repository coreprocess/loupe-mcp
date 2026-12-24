import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../../src/config/env.ts';
import { LoupeError } from '../../src/core/errors.ts';

const SERVICES = {
    LOUPE_DOCUMENT_INTELLIGENCE_ENDPOINT: 'https://documents.example.com/',
    LOUPE_OPENAI_ENDPOINT: 'https://openai.example.com',
};

const expectConfigError = (env: Record<string, string>, variable: RegExp): void => {
    assert.throws(
        () => loadConfig(env),
        (error: unknown) =>
            error instanceof LoupeError && error.code === 'config_invalid' && variable.test(error.message)
    );
};

const HTTP = {
    ...SERVICES,
    LOUPE_TRANSPORT: 'http',
    LOUPE_PUBLIC_URL: 'https://loupe.example.com',
    LOUPE_AUTH_TENANT_ID: '11111111-2222-3333-4444-555555555555',
    LOUPE_AUTH_CLIENT_ID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    LOUPE_STORE_ACCOUNT_URL: 'https://store.example.com',
    LOUPE_ARTIFACT_HOSTS: 'https://lighttable.example.com=http://lighttable.internal:8080',
};

const BROKER = {
    ...HTTP,
    LOUPE_AUTH: 'entra-broker',
    LOUPE_AUTH_CLIENT_SECRET: 'secret',
    LOUPE_AUTH_SIGNING_KEY: 'k'.repeat(32),
};

describe('configuration', () => {
    it('applies the documented defaults in stdio mode', () => {
        const config = loadConfig(SERVICES);
        assert.equal(config.transport, 'stdio');
        assert.equal(config.auth.mode, 'none');
        assert.equal(config.store.kind, 'filesystem');
        assert.equal(config.retentionMs, 2 * 86_400_000);
        assert.deepEqual(config.artifactHosts, []);
        assert.equal(config.vision.model, 'gpt-5.6-luna');
        assert.equal(config.vision.reasoningEffort, 'medium');
        assert.equal(config.documentIntelligence.endpoint, 'https://documents.example.com');
        assert.equal(config.documentIntelligence.key, undefined);
        assert.deepEqual(
            {
                maxFileBytes: config.limits.maxFileBytes,
                jobMaxFiles: config.limits.jobMaxFiles,
                jobMaxBytes: config.limits.jobMaxBytes,
                maxPages: config.limits.maxPages,
                accurateMaxPages: config.limits.accurateMaxPages,
                analysisConcurrency: config.limits.analysisConcurrency,
                visionConcurrency: config.limits.visionConcurrency,
            },
            {
                maxFileBytes: 134_217_728,
                jobMaxFiles: 1000,
                jobMaxBytes: 10_737_418_240,
                maxPages: 2000,
                accurateMaxPages: 100,
                analysisConcurrency: 4,
                visionConcurrency: 8,
            }
        );
    });

    it('configures an http deployment with Entra and a blob store', () => {
        const config = loadConfig({ ...HTTP, LOUPE_VISION_MODEL: 'vision-deployment', LOUPE_OPENAI_KEY: 'secret' });
        assert.equal(config.auth.mode, 'entra');
        assert.equal(config.auth.requiredRole, 'Loupe.User');
        assert.equal(config.store.kind, 'azureblob');
        assert.equal(config.vision.model, 'vision-deployment');
        assert.equal(config.openai.key, 'secret');
        assert.equal(config.auth.signingKey, undefined);
        assert.deepEqual(config.artifactHosts, [
            { origin: 'https://lighttable.example.com', address: 'http://lighttable.internal:8080' },
        ]);
    });

    it('requires a signing key only where Loupe issues tokens itself', () => {
        assert.equal(loadConfig(BROKER).auth.signingKey?.length, 32);
        expectConfigError({ ...BROKER, LOUPE_AUTH_SIGNING_KEY: '' }, /LOUPE_AUTH_SIGNING_KEY/);
        expectConfigError({ ...BROKER, LOUPE_AUTH_SIGNING_KEY: 'short' }, /LOUPE_AUTH_SIGNING_KEY/);
    });

    it('requires valid artifact hosts for http', () => {
        expectConfigError({ ...HTTP, LOUPE_ARTIFACT_HOSTS: '' }, /LOUPE_ARTIFACT_HOSTS: required/);
        expectConfigError(
            { ...HTTP, LOUPE_ARTIFACT_HOSTS: 'http://lighttable.example.com' },
            /LOUPE_ARTIFACT_HOSTS: .*must use https/
        );
        expectConfigError({ ...SERVICES, LOUPE_ARTIFACT_HOSTS: 'lighttable' }, /LOUPE_ARTIFACT_HOSTS: 'lighttable'/);
    });

    it('requires the service endpoints', () => {
        expectConfigError(
            { LOUPE_OPENAI_ENDPOINT: SERVICES.LOUPE_OPENAI_ENDPOINT },
            /LOUPE_DOCUMENT_INTELLIGENCE_ENDPOINT/
        );
        expectConfigError({ ...SERVICES, LOUPE_OPENAI_ENDPOINT: 'not a url' }, /LOUPE_OPENAI_ENDPOINT/);
    });

    it('requires a retention beyond the job duration', () => {
        expectConfigError({ ...SERVICES, LOUPE_RETENTION: 'PT12H' }, /LOUPE_RETENTION/);
        assert.ok(loadConfig({ ...SERVICES, LOUPE_RETENTION: 'PT3H', LOUPE_MAX_JOB_DURATION: 'PT1H' }));
    });

    it('refuses unsafe or incomplete deployments', () => {
        expectConfigError({ ...HTTP, LOUPE_AUTH: 'none' }, /LOUPE_AUTH/);
        expectConfigError({ ...HTTP, LOUPE_AUTH_CLIENT_ID: '' }, /LOUPE_AUTH_CLIENT_ID/);
        expectConfigError({ ...HTTP, LOUPE_STORE_ACCOUNT_URL: '' }, /LOUPE_STORE_ACCOUNT_URL/);
        expectConfigError({ ...HTTP, LOUPE_AUTH: 'entra-broker' }, /LOUPE_AUTH_CLIENT_ASSERTION_FILE/);
        expectConfigError({ ...SERVICES, LOUPE_VISION_REASONING_EFFORT: 'extreme' }, /LOUPE_VISION_REASONING_EFFORT/);
        expectConfigError({ ...SERVICES, LOUPE_MAX_PAGES: '0' }, /LOUPE_MAX_PAGES/);
    });
});
