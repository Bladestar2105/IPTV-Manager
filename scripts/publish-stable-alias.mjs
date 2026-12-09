import { execFileSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isStableReleaseTag, latestStableRelease } from './container-release-retention.mjs';

const run = (binary, args) => execFileSync(binary, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120_000
}).trim();

export async function publishStableAlias() {
    const repository = process.env.GITHUB_REPOSITORY;
    const requiredTag = process.env.REQUIRED_STABLE_TAG;
    if (!isStableReleaseTag(requiredTag)) throw new Error('Invalid required stable release tag');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '') || !process.env.GH_TOKEN) {
        throw new Error('Repository and GitHub token required');
    }
    let selected;
    for (let attempt = 1; attempt <= 5; attempt++) {
        try {
            const releases = JSON.parse(run('gh', ['api', '--paginate', '--slurp',
                `repos/${repository}/releases?per_page=100`])).flat().map(r => ({
                tag: r.tag_name, publishedAt: r.published_at, draft: r.draft, prerelease: r.prerelease
            }));
            console.log(JSON.stringify({ attempt, requiredTag, stableReleases: releases.filter(r => isStableReleaseTag(r.tag)) }));
            selected = latestStableRelease(releases, requiredTag);
            break;
        } catch (error) {
            if (attempt === 5) throw error;
            console.warn(`Stable release inventory attempt ${attempt}/5 failed; retrying in 10 seconds.`);
            await setTimeout(10_000);
        }
    }
    console.log(JSON.stringify({ selectedRelease: selected }));
    let object = JSON.parse(run('gh', ['api', `repos/${repository}/git/ref/tags/${selected.tag}`])).object;
    for (let depth = 0; object?.type === 'tag' && depth < 10; depth++) {
        if (!/^[a-f0-9]{40}$/.test(object.sha || '')) throw new Error('Invalid annotated stable release tag');
        object = JSON.parse(run('gh', ['api', `repos/${repository}/git/tags/${object.sha}`])).object;
    }
    const revision = object?.type === 'commit' ? object.sha : null;
    if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Unresolved stable release commit');
    const image = `ghcr.io/${repository.toLowerCase()}`;
    function inspect(reference, field) {
        return JSON.parse(run('docker', ['buildx', 'imagetools', 'inspect', '--format', `{{json .${field}}}`, reference]));
    }
    function digestAt(reference) {
        const digest = inspect(reference, 'Manifest').digest;
        if (!/^sha256:[a-f0-9]{64}$/.test(digest || '')) throw new Error('Invalid image manifest digest');
        return digest;
    }
    const source = `${image}:${selected.tag}`;
    const digest = digestAt(source);
    const config = inspect(`${image}@${digest}`, 'Image');
    if (config?.config?.Labels?.['org.opencontainers.image.revision'] !== revision) {
        throw new Error('Stable image revision does not match the published release tag');
    }
    console.log(JSON.stringify({ source, revision, digest }));
    run('docker', ['buildx', 'imagetools', 'create', '--prefer-index=false',
        '--tag', `${image}:Stable-Latest`, `${image}@${digest}`]);
    if (digestAt(source) !== digest) throw new Error('Stable source manifest digest changed during publication');
    if (digestAt(`${image}:Stable-Latest`) !== digest) throw new Error('Stable alias manifest digest verification failed');
    console.log(JSON.stringify({ alias: `${image}:Stable-Latest`, verifiedDigest: digest }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    publishStableAlias().catch(error => { console.error(error.message); process.exitCode = 1; });
}
