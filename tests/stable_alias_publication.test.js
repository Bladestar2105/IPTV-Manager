import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn().mockResolvedValue() }));

const revision = 'a'.repeat(40);
const digest = `sha256:${'b'.repeat(64)}`;
const oldDigest = `sha256:${'c'.repeat(64)}`;
const image = 'ghcr.io/example/server';
const old = { tag_name: 'Stable-26.11.08', published_at: '2026-11-08T10:00:00Z', draft: false, prerelease: false };
const current = { ...old, tag_name: 'Stable-26.12.02', published_at: '2026-12-02T18:39:00Z' };

describe('stable alias publication', () => {
    let commands, inventories, imageRevision, aliasDigest, sourceReads, changedSource, annotatedTag;
    beforeEach(async () => {
        commands = [];
        inventories = [[old, current]];
        imageRevision = revision;
        aliasDigest = digest;
        sourceReads = 0;
        changedSource = false;
        annotatedTag = false;
        vi.stubEnv('GITHUB_REPOSITORY', 'Example/Server');
        vi.stubEnv('REQUIRED_STABLE_TAG', current.tag_name);
        vi.stubEnv('GH_TOKEN', 'test-token');
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { execFileSync } = await import('node:child_process');
        execFileSync.mockImplementation((binary, args) => {
            commands.push([binary, ...args]);
            if (binary === 'gh') {
                if (args.includes('--paginate')) return JSON.stringify([inventories.length > 1 ? inventories.shift() : inventories[0]]);
                if (args[1].includes('/git/')) return JSON.stringify({ object: annotatedTag && args[1].includes('/git/ref/')
                    ? { type: 'tag', sha: 'e'.repeat(40) } : { type: 'commit', sha: revision } });
                return revision;
            }
            if (args.includes('create')) return '';
            const reference = args.at(-1);
            if (args.includes('{{json .Image}}')) return JSON.stringify({ config: { Labels: { 'org.opencontainers.image.revision': imageRevision } } });
            if (reference.endsWith(':Stable-Latest')) return JSON.stringify({ digest: aliasDigest });
            sourceReads++;
            return JSON.stringify({ digest: changedSource && sourceReads > 1 ? oldDigest : digest });
        });
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });
    const publish = async () => (await import('../scripts/publish-stable-alias.mjs')).publishStableAlias();
    const writes = () => commands.filter(command => command.includes('create'));

    it('retries incomplete inventory, pins the verified digest, and verifies both final tags', async () => {
        inventories = [[old], [old, current]];
        await publish();
        expect(commands.filter(command => command.includes('--paginate'))).toHaveLength(2);
        expect(writes()).toEqual([['docker', 'buildx', 'imagetools', 'create', '--prefer-index=false', '--tag', `${image}:Stable-Latest`, `${image}@${digest}`]]);
        expect(commands).toContainEqual(['gh', 'api', 'repos/Example/Server/git/ref/tags/Stable-26.12.02']);
        expect(commands).toContainEqual(['docker', 'buildx', 'imagetools', 'inspect', '--format', '{{json .Image}}', `${image}@${digest}`]);
        expect(sourceReads).toBe(2);
        expect(commands.at(-1).at(-1)).toBe(`${image}:Stable-Latest`);
        expect(console.log).toHaveBeenCalledWith(expect.stringContaining('2026-12-02T18:39:00Z'));
    });
    it('keeps publication ordering when an older release is requested', async () => {
        vi.stubEnv('REQUIRED_STABLE_TAG', old.tag_name);
        await publish();
        expect(commands.some(command => command.includes('repos/Example/Server/git/ref/tags/Stable-26.12.02'))).toBe(true);
    });
    it('resolves an annotated Git tag to its exact commit', async () => {
        annotatedTag = true;
        await publish();
        expect(commands).toContainEqual(['gh', 'api', `repos/Example/Server/git/tags/${'e'.repeat(40)}`]);
    });
    it('fails closed after bounded inventory retries without touching the registry', async () => {
        inventories = [[old]];
        await expect(publish()).rejects.toThrow(/Required stable release/);
        expect(commands.filter(command => command.includes('--paginate'))).toHaveLength(5);
        expect(commands.some(command => command[0] === 'docker')).toBe(false);
    });
    it.each(['Stable-Latest', 'Stable-26.02.30', 'Stable-26.12.02\n', ''])('rejects invalid required tag %j before external commands', async tag => {
        vi.stubEnv('REQUIRED_STABLE_TAG', tag);
        await expect(publish()).rejects.toThrow(/required stable/i);
        expect(commands).toEqual([]);
    });
    it('rejects an image revision that differs from its published Git tag', async () => {
        imageRevision = 'd'.repeat(40);
        await expect(publish()).rejects.toThrow(/revision/);
        expect(writes()).toEqual([]);
    });
    it('fails when the resulting alias does not match the candidate manifest digest', async () => {
        aliasDigest = oldDigest;
        await expect(publish()).rejects.toThrow(/alias.*digest/i);
        expect(writes()).toHaveLength(1);
    });
    it('detects a changed immutable source tag after publication', async () => {
        changedSource = true;
        await expect(publish()).rejects.toThrow(/source.*digest/i);
    });
});

describe('manual alias recovery workflow', () => {
    it('runs only a main-branch alias repair with current helper code and package write access', () => {
        const workflow = readFileSync(new URL('../.github/workflows/package.yml', import.meta.url), 'utf8');
        expect(workflow).toMatch(/workflow_dispatch:\s+inputs:\s+stable_tag:\s+description:.*\n\s+required: true\s+type: string/);
        const validate = workflow.split('  validate:')[1].split('  build-docker:')[0];
        expect(validate).toContain("if: github.event_name != 'workflow_dispatch'");
        expect(workflow.split('  build-docker:')[1].split('  release-package:')[0])
            .toContain("if: github.event_name != 'workflow_dispatch'");
        expect(workflow.split('  release-package:')[1].split('  repair-stable-alias:')[0])
            .toContain("if: github.event_name != 'workflow_dispatch' && (");
        const repair = workflow.split('  repair-stable-alias:')[1];
        expect(repair).toContain("if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'");
        expect(repair).toMatch(/uses: actions\/checkout@[0-9a-f]{40}(?: +#[^\n]*)?\s+with:\s+ref: main/);
        expect(repair).toMatch(/contents: read\s+packages: write/);
        expect(repair).toContain('REQUIRED_STABLE_TAG: ${{ inputs.stable_tag }}');
        expect(repair).toContain('run: node scripts/publish-stable-alias.mjs');
        expect(repair).not.toMatch(/npm ci|docker\/build-push-action|action-gh-release/);
        expect(workflow.match(/run: node scripts\/publish-stable-alias.mjs/g)).toHaveLength(2);
        expect(workflow).toContain('REQUIRED_STABLE_TAG: ${{ github.ref_name }}');
        expect(workflow).toContain('group: ghcr-${{ github.repository }}');
    });
});
