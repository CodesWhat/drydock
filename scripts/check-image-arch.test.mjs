import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL('check-image-arch.sh', import.meta.url));

const ARM64 = 'b7 00';
const AMD64 = '3e 00';
const BINARIES = ['/sbin/tini', '/usr/local/bin/node', '/bin/healthcheck'];

test('documents registry access, digest and local-only examples, and tag-index resolution', async () => {
  const script = await readFile(scriptPath, 'utf8');
  const comments = script
    .split('\n')
    .filter((line) => line.startsWith('#'))
    .join('\n');

  assert.match(comments, /must be registry-accessible/u);
  assert.match(comments, /scripts\/check-image-arch\.sh drydock:dev linux\/arm64/u);
  assert.match(
    comments,
    /skips the\n# registry and probes the local image \(docker run --pull never\)/u,
  );
  assert.match(
    comments,
    /scripts\/check-image-arch\.sh 'ghcr\.io\/codeswhat\/drydock@sha256:<digest>' linux\/arm64/u,
  );
  assert.match(comments, /docker run uses --pull always/u);
  assert.match(comments, /Tag references can also resolve to an index/u);
  assert.doesNotMatch(comments, /no digest, or already a single-platform manifest/u);
});

function probeLines(bytesByBinary) {
  // busybox `od -An` prefixes its output with a space, so the real probe emits
  // "<path> <b0> <b1>" with runs of whitespace the caller has to collapse.
  return Object.entries(bytesByBinary)
    .map(([path, bytes]) => `${path}  ${bytes}`)
    .join('\n');
}

function allBinaries(bytes) {
  return probeLines(Object.fromEntries(BINARIES.map((path) => [path, bytes])));
}

const AMD64_DIGEST = 'sha256:1111111111111111111111111111111111111111111111111111111111aaaa';
const ARM64_DIGEST = 'sha256:2222222222222222222222222222222222222222222222222222222222bbbb';
const ATTESTATION_DIGEST = 'sha256:3333333333333333333333333333333333333333333333333333333333cccc';

// A raw `docker buildx imagetools inspect --raw` document for a two-platform
// index, plus an attestation entry (os "unknown" with a
// vnd.docker.reference.type annotation) that must never be mistaken for a
// requested platform's manifest.
function twoPlatformIndex({ includeAmd64 = true, includeArm64 = true } = {}) {
  const manifests = [];
  if (includeAmd64) {
    manifests.push({
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: AMD64_DIGEST,
      size: 1234,
      platform: { architecture: 'amd64', os: 'linux' },
    });
  }
  if (includeArm64) {
    manifests.push({
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: ARM64_DIGEST,
      size: 1234,
      platform: { architecture: 'arm64', os: 'linux' },
    });
  }
  manifests.push({
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    digest: ATTESTATION_DIGEST,
    size: 567,
    platform: { architecture: 'unknown', os: 'unknown' },
    annotations: {
      'vnd.docker.reference.type': 'attestation-manifest',
      'vnd.docker.reference.digest': AMD64_DIGEST,
    },
  });
  return JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests,
  });
}

// A single-platform manifest: no `manifests` array, so the script's is-index
// check is false and it has to run the reference unchanged.
const SINGLE_PLATFORM_MANIFEST = JSON.stringify({
  schemaVersion: 2,
  mediaType: 'application/vnd.oci.image.manifest.v1+json',
  config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: AMD64_DIGEST },
  layers: [],
});

/**
 * Runs the guard with a fake `docker` first on PATH that replays canned probe
 * output, so the ELF byte comparison is exercised without building an image.
 * `buildx imagetools inspect --raw` is answered separately from `docker run`
 * so the two calls the script now makes don't collide.
 */
async function runGuard({
  probeOutput = allBinaries(ARM64),
  dockerExit = 0,
  dockerStderr = '',
  inspectExit = 0,
  inspectStderr = '',
  localImage = false,
  rawManifest = SINGLE_PLATFORM_MANIFEST,
  args = ['drydock:test', 'linux/arm64'],
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'drydock-image-arch-'));
  try {
    const probeFile = join(dir, 'probe-output');
    const manifestFile = join(dir, 'raw-manifest');
    const argsLog = join(dir, 'docker-args.log');
    await writeFile(probeFile, probeOutput === '' ? '' : `${probeOutput}\n`);
    await writeFile(manifestFile, rawManifest);

    const fakeDocker = join(dir, 'docker');
    await writeFile(
      fakeDocker,
      `#!/bin/sh
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  [ "$LOCAL_IMAGE" = "1" ] && exit 0
  exit 1
fi
if [ "$1" = "buildx" ] && [ "$2" = "imagetools" ] && [ "$3" = "inspect" ]; then
  if [ "$INSPECT_EXIT" != "0" ]; then
    printf '%s\\n' "$INSPECT_STDERR" >&2
    exit "$INSPECT_EXIT"
  fi
  cat "$RAW_MANIFEST_FILE"
  exit 0
fi
printf '%s\\n' "$*" > "$DOCKER_ARGS_LOG"
if [ -n "$DOCKER_STDERR" ]; then
  printf '%s\\n' "$DOCKER_STDERR" >&2
fi
if [ "$DOCKER_EXIT" != "0" ]; then
  exit "$DOCKER_EXIT"
fi
cat "$PROBE_OUTPUT_FILE"
`,
    );
    await chmod(fakeDocker, 0o755);

    const env = {
      ...process.env,
      DOCKER_ARGS_LOG: argsLog,
      DOCKER_EXIT: String(dockerExit),
      DOCKER_STDERR: dockerStderr,
      INSPECT_EXIT: String(inspectExit),
      INSPECT_STDERR: inspectStderr,
      LOCAL_IMAGE: localImage ? '1' : '0',
      PROBE_OUTPUT_FILE: probeFile,
      RAW_MANIFEST_FILE: manifestFile,
      PATH: `${dir}:${process.env.PATH}`,
    };

    const readArgs = async () => {
      try {
        return await readFile(argsLog, 'utf8');
      } catch {
        return '';
      }
    };

    try {
      const { stdout, stderr } = await execFileAsync('bash', [scriptPath, ...args], { env });
      return { code: 0, output: `${stdout}${stderr}`, dockerArgs: await readArgs() };
    } catch (error) {
      return {
        code: error.code,
        output: `${error.stdout ?? ''}${error.stderr ?? ''}`,
        dockerArgs: await readArgs(),
      };
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('refuses an inaccessible registry reference before an otherwise successful probe', async () => {
  const result = await runGuard({
    inspectExit: 1,
    inspectStderr: 'pull access denied for drydock:test',
  });

  assert.equal(result.code, 1);
  assert.match(result.output, /Could not inspect drydock:test: pull access denied/u);
  assert.equal(result.dockerArgs, '');
  assert.doesNotMatch(result.output, /All 3 binaries/u);
});

test('resolves a tag reference to its platform manifest when the tag names an index', async () => {
  const result = await runGuard({
    args: ['ghcr.io/codeswhat/drydock:dev', 'linux/arm64'],
    rawManifest: twoPlatformIndex(),
  });

  assert.equal(result.code, 0);
  assert.match(result.dockerArgs, new RegExp(`ghcr.io/codeswhat/drydock@${ARM64_DIGEST}`, 'u'));
  assert.match(result.dockerArgs, /--pull always/u);
});

test('passes when every binary is aarch64 on linux/arm64', async () => {
  const result = await runGuard();

  assert.equal(result.code, 0);
  for (const path of BINARIES) {
    assert.match(result.output, new RegExp(`ok: linux/arm64 ${path} e_machine=b7 00`, 'u'));
  }
  assert.match(result.output, /All 3 binaries/u);
});

test('passes when every binary is x86-64 on linux/amd64', async () => {
  const result = await runGuard({
    probeOutput: allBinaries(AMD64),
    args: ['drydock:test', 'linux/amd64'],
  });

  assert.equal(result.code, 0);
  assert.match(result.output, /All 3 binaries in drydock:test are x86-64/u);
});

test('fails when an arm64-labelled image holds x86-64 binaries, the drydock#1021 shape', async () => {
  const result = await runGuard({ probeOutput: allBinaries(AMD64) });

  assert.equal(result.code, 1);
  assert.match(result.output, /\/sbin\/tini has e_machine=3e 00, expected b7 00/u);
  assert.match(result.output, /3 of 3 binaries have the wrong architecture/u);
  assert.match(result.output, /drydock#1021/u);
});

test('fails when a single binary is the wrong architecture', async () => {
  const result = await runGuard({
    probeOutput: probeLines({
      '/sbin/tini': ARM64,
      '/usr/local/bin/node': AMD64,
      '/bin/healthcheck': ARM64,
    }),
  });

  assert.equal(result.code, 1);
  assert.match(result.output, /1 of 3 binaries have the wrong architecture/u);
});

test('fails when a checked binary is absent from the image', async () => {
  const result = await runGuard({
    probeOutput: probeLines({
      '/sbin/tini': ARM64,
      '/usr/local/bin/node': ARM64,
      '/bin/healthcheck': 'MISSING MISSING',
    }),
  });

  assert.equal(result.code, 1);
  assert.match(result.output, /\/bin\/healthcheck is missing from the image/u);
});

test('fails when the probe returns fewer binaries than expected', async () => {
  const result = await runGuard({ probeOutput: `/sbin/tini  ${ARM64}` });

  assert.equal(result.code, 1);
  assert.match(result.output, /Expected 3 binaries in drydock:test \(linux\/arm64\), read 1/u);
});

test('fails when the probe returns nothing at all', async () => {
  const result = await runGuard({ probeOutput: '' });

  assert.equal(result.code, 1);
  assert.match(result.output, /read 0/u);
});

test('surfaces the docker error when the image cannot be run for the platform', async () => {
  const result = await runGuard({
    dockerExit: 125,
    dockerStderr: 'no matching manifest for linux/arm64',
  });

  assert.equal(result.code, 1);
  assert.match(result.output, /Could not read drydock:test as linux\/arm64/u);
  assert.match(result.output, /no matching manifest for linux\/arm64/u);
});

test('probes the image with the platform and its own node, reading offset 18, with no shell', async () => {
  const result = await runGuard();

  assert.equal(result.code, 0);
  assert.match(
    result.dockerArgs,
    /^run --rm --pull always --platform linux\/arm64 --entrypoint node drydock:test -e /u,
  );
  assert.match(result.dockerArgs, /fs\.readSync\(fd, header, 0, 2, 18\)/u);
  assert.doesNotMatch(result.dockerArgs, /--entrypoint sh/u);
  assert.doesNotMatch(result.dockerArgs, /\bod -An\b/u);
  // The probe script is one argument and the paths follow it as node arguments.
  const trailing = result.dockerArgs.trim().split('\n').at(-1);
  assert.equal(trailing, `} ${BINARIES.join(' ')}`);
});

test('probes the hardened image paths when asked for the hardened flavor', async () => {
  const hardened = ['/usr/bin/tini', '/usr/bin/node', '/bin/healthcheck'];
  const result = await runGuard({
    probeOutput: probeLines({
      '/usr/bin/tini': ARM64,
      '/usr/bin/node': ARM64,
      '/bin/healthcheck': ARM64,
    }),
    args: ['drydock-hardened:smoke', 'linux/arm64', 'hardened'],
    localImage: true,
  });

  assert.equal(result.code, 0);
  assert.match(
    result.dockerArgs,
    /^run --rm --pull never --platform linux\/arm64 --entrypoint node drydock-hardened:smoke -e /u,
  );
  assert.equal(result.dockerArgs.trim().split('\n').at(-1), `} ${hardened.join(' ')}`);
  for (const path of hardened) {
    assert.match(result.output, new RegExp(`ok: linux/arm64 ${path} e_machine=b7 00`, 'u'));
  }
  assert.match(result.output, /All 3 binaries in drydock-hardened:smoke are aarch64/u);
});

test('fails the hardened flavor when its image holds x86-64 binaries under an arm64 label', async () => {
  const result = await runGuard({
    probeOutput: probeLines({
      '/usr/bin/tini': AMD64,
      '/usr/bin/node': AMD64,
      '/bin/healthcheck': AMD64,
    }),
    args: ['drydock-hardened:smoke', 'linux/arm64', 'hardened'],
    localImage: true,
  });

  assert.equal(result.code, 1);
  assert.match(result.output, /3 of 3 binaries have the wrong architecture/u);
});

test('rejects an unknown image flavor before running anything', async () => {
  const result = await runGuard({ args: ['drydock:test', 'linux/arm64', 'distroless'] });

  assert.equal(result.code, 2);
  assert.match(result.output, /Unknown image flavor distroless/u);
  assert.equal(result.dockerArgs, '');
});

test('the probe script reads real ELF bytes with only node, so a shell-less image works', async () => {
  // Pull the probe out of the script and run it with this machine's node against
  // a hand-made ELF header, so the part that only ever ran inside a container is
  // exercised for real: found, wrong-arch, and missing paths.
  const script = await readFile(scriptPath, 'utf8');
  const probe = /^probe='([^']*)'$/mu.exec(script)?.[1];
  assert.ok(probe, 'probe script not found in check-image-arch.sh');

  const dir = await mkdtemp(join(tmpdir(), 'drydock-image-arch-probe-'));
  try {
    const header = Buffer.alloc(64);
    header.write('\u007fELF', 0, 'latin1');
    header[18] = 0xb7;
    header[19] = 0x00;
    const arm = join(dir, 'arm64-binary');
    const amd = join(dir, 'amd64-binary');
    const tiny = join(dir, 'tiny-file');
    await writeFile(arm, header);
    header[18] = 0x3e;
    await writeFile(amd, header);
    await writeFile(tiny, 'x');
    const missing = join(dir, 'missing');

    const { stdout } = await execFileAsync(process.execPath, [
      '-e',
      probe,
      arm,
      amd,
      tiny,
      missing,
    ]);

    assert.deepEqual(stdout.trim().split('\n'), [
      `${arm} b7 00`,
      `${amd} 3e 00`,
      `${tiny} MISSING MISSING`,
      `${missing} MISSING MISSING`,
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('accepts an explicit platform variant', async () => {
  const result = await runGuard({ args: ['drydock:test', 'linux/arm64/v8'] });

  assert.equal(result.code, 0);
});

test('refuses a platform whose e_machine value it does not know', async () => {
  const result = await runGuard({ args: ['drydock:test', 'linux/s390x'] });

  assert.equal(result.code, 2);
  assert.match(result.output, /Unsupported platform linux\/s390x/u);
});

test('exits 2 on a usage error', async () => {
  const result = await runGuard({ args: ['drydock:test'] });

  assert.equal(result.code, 2);
  assert.match(result.output, /Usage:/u);
});

test('ignores the pull progress docker writes to stderr', async () => {
  // docker run reports "Pulling fs layer" and friends on stderr, and a release
  // runner has never seen the image, so that is around 30 lines ahead of the
  // probe's three. Folding stderr into the parsed output made every fresh
  // runner report a bogus count.
  const result = await runGuard({
    dockerStderr: [
      "Unable to find image 'drydock:test' locally",
      'docker.io/codeswhat/drydock@sha256:abc: Pulling from codeswhat/drydock',
      '7187e76a6f79: Pulling fs layer',
      '17aac500c743: Pull complete',
      'Status: Downloaded newer image for drydock:test',
    ].join('\n'),
  });

  assert.equal(result.code, 0);
  assert.match(result.output, /All 3 binaries/u);
});

test('ignores stdout lines that are not one of the probed binaries', async () => {
  const result = await runGuard({
    probeOutput: `WARNING: something noisy\n${allBinaries(ARM64)}\n/usr/bin/env  b7 00`,
  });

  assert.equal(result.code, 0);
  assert.match(result.output, /All 3 binaries/u);
});

test('reports a probe line that carries no e_machine bytes', async () => {
  const result = await runGuard({
    probeOutput: `/sbin/tini\n/usr/local/bin/node  ${ARM64}\n/bin/healthcheck  ${ARM64}`,
  });

  assert.equal(result.code, 1);
  assert.match(result.output, /Unreadable probe output/u);
});

test('resolves the linux/amd64 manifest digest from an index and runs that, not the index digest', async () => {
  const result = await runGuard({
    args: ['ghcr.io/codeswhat/drydock:release-staging-1@sha256:indexdigest0000', 'linux/amd64'],
    probeOutput: allBinaries(AMD64),
    rawManifest: twoPlatformIndex(),
  });

  assert.equal(result.code, 0);
  assert.match(result.dockerArgs, new RegExp(`ghcr.io/codeswhat/drydock@${AMD64_DIGEST}`, 'u'));
  assert.ok(!result.dockerArgs.includes('sha256:indexdigest0000'));
});

test('resolves the linux/arm64 manifest digest from the same index', async () => {
  const result = await runGuard({
    args: ['ghcr.io/codeswhat/drydock:release-staging-1@sha256:indexdigest0000', 'linux/arm64'],
    probeOutput: allBinaries(ARM64),
    rawManifest: twoPlatformIndex(),
  });

  assert.equal(result.code, 0);
  assert.match(result.dockerArgs, new RegExp(`ghcr.io/codeswhat/drydock@${ARM64_DIGEST}`, 'u'));
  assert.ok(!result.dockerArgs.includes('sha256:indexdigest0000'));
});

test('fails before any docker run when a platform is missing from the index', async () => {
  const result = await runGuard({
    args: ['ghcr.io/codeswhat/drydock:release-staging-1@sha256:indexdigest0000', 'linux/arm64'],
    rawManifest: twoPlatformIndex({ includeArm64: false }),
  });

  assert.equal(result.code, 1);
  assert.match(result.output, /has no manifest for linux\/arm64/u);
  assert.match(result.output, /linux\/amd64/u);
  assert.equal(result.dockerArgs, '');
});

test('fails when an index carries more than one manifest for the requested platform', async () => {
  const duplicateIndex = JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [
      {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: AMD64_DIGEST,
        size: 1234,
        platform: { architecture: 'amd64', os: 'linux' },
      },
      {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: ARM64_DIGEST,
        size: 1234,
        platform: { architecture: 'amd64', os: 'linux' },
      },
    ],
  });
  const result = await runGuard({
    args: ['ghcr.io/codeswhat/drydock:release-staging-1@sha256:indexdigest0000', 'linux/amd64'],
    rawManifest: duplicateIndex,
  });

  assert.equal(result.code, 1);
  assert.match(result.output, /2 manifests matching linux\/amd64/u);
  assert.equal(result.dockerArgs, '');
});

test('runs a non-index reference unchanged', async () => {
  const result = await runGuard({
    args: ['ghcr.io/codeswhat/drydock:release-staging-1@sha256:indexdigest0000', 'linux/amd64'],
    probeOutput: allBinaries(AMD64),
    rawManifest: SINGLE_PLATFORM_MANIFEST,
  });

  assert.equal(result.code, 0);
  assert.match(
    result.dockerArgs,
    /ghcr\.io\/codeswhat\/drydock:release-staging-1@sha256:indexdigest0000/u,
  );
});

test('probes a local-only tag without a registry inspect and without pulling', async () => {
  const result = await runGuard({
    args: ['drydock:dev', 'linux/arm64'],
    localImage: true,
    // Would fail the run if the script still tried the remote inspect.
    inspectExit: 1,
    inspectStderr: 'pull access denied for drydock',
  });

  assert.equal(result.code, 0);
  assert.match(
    result.output,
    /drydock:dev is in the local image store, skipping registry inspection/u,
  );
  assert.match(
    result.dockerArgs,
    /^run --rm --pull never --platform linux\/arm64 --entrypoint node drydock:dev -e /u,
  );
});

test('still inspects a digest reference even when a same-named image is local', async () => {
  const result = await runGuard({
    args: ['ghcr.io/codeswhat/drydock@sha256:indexdigest0000', 'linux/arm64'],
    localImage: true,
    inspectExit: 1,
    inspectStderr: 'manifest unknown',
  });

  assert.equal(result.code, 1);
  assert.match(
    result.output,
    /Could not inspect ghcr\.io\/codeswhat\/drydock@sha256:indexdigest0000/u,
  );
  assert.equal(result.dockerArgs, '');
});

test('reports a local-only image built for the wrong architecture', async () => {
  const result = await runGuard({
    args: ['drydock:dev', 'linux/arm64'],
    localImage: true,
    probeOutput: allBinaries(AMD64),
  });

  assert.equal(result.code, 1);
  assert.match(result.output, /is not a linux\/arm64 image/u);
});
