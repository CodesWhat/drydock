import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL('engine-compat-smoke.sh', import.meta.url));
const IMAGE = 'registry.example/drydock:test';

// A fake docker that answers just enough of the CLI for the smoke to run, logs
// every call, and is steered by environment variables.
const FAKE_DOCKER = `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_LOG"
case "$*" in
  "image inspect docker:"*) exit 1 ;;
  "run -d --privileged "*) exit 0 ;;
  "volume create "*) exit 0 ;;
  "ps -aq --filter "*) echo cid1; exit 0 ;;
  "volume ls -q --filter "*) echo vol1; exit 0 ;;
  "rm -f -v "*|"volume rm "*|"rmi "*) exit 0 ;;
  "logs --tail "*) echo "daemon said no"; exit 0 ;;
  "exec "*" docker version") [ "$STUB_DAEMON_DOWN" = "1" ] && exit 1; exit 0 ;;
  "exec "*" docker version --format "*) echo "27.3.1 1.47 1.24"; exit 0 ;;
  "exec "*" docker image inspect "*) echo "registry.example/drydock@sha256:abc123"; exit 0 ;;
  "exec "*" docker inspect -f {{.State.Health.Status}} "*) echo healthy; exit 0 ;;
  "exec "*" docker inspect -f {{.State.Running}} {{.Config.Image}} "*)
    [ "$STUB_TARGET_STOPPED" = "1" ] && running=false || running=true
    if [ "$STUB_UPDATED" = "1" ] && [ -f "$STUB_LOG.updated.$2" ]; then echo "$running nginx:1.26.3-alpine@sha256:1eadbb07820339e8bbfed18c771691970baee292ec4ab2558f1453d26153e22d"; else echo "$running nginx:1.26.0-alpine"; fi
    exit 0 ;;
  "exec "*" docker inspect -f {{.Config.Image}} "*)
    if [ "$STUB_UPDATED" = "1" ] && [ -f "$STUB_LOG.updated.$2" ]; then echo "nginx:1.26.3-alpine@sha256:1eadbb07820339e8bbfed18c771691970baee292ec4ab2558f1453d26153e22d"; else echo "nginx:1.26.0-alpine"; fi
    exit 0 ;;
  "exec "*" docker logs "*) printf '%s\\n' "$STUB_DD_LOG"; exit 0 ;;
  "exec "*" docker "*) exit 0 ;;
  "version --format "*) echo "29.9.1 1.56 1.40"; exit 0 ;;
  "image inspect -f "*) echo "registry.example/drydock@sha256:abc123"; exit 0 ;;
  "inspect -f {{.State.Health.Status}} "*) echo healthy; exit 0 ;;
  "inspect -f {{.State.Running}} {{.Config.Image}} "*)
    if [ "$STUB_UPDATED" = "1" ] && [ -f "$STUB_LOG.updated.direct" ]; then echo "true nginx:1.26.3-alpine@sha256:1eadbb07820339e8bbfed18c771691970baee292ec4ab2558f1453d26153e22d"; else echo "true nginx:1.26.0-alpine"; fi
    exit 0 ;;
  "inspect -f {{.State.Running}} "*) echo true; exit 0 ;;
  "inspect -f {{.Config.Image}} "*)
    if [ "$STUB_UPDATED" = "1" ] && [ -f "$STUB_LOG.updated.direct" ]; then echo "nginx:1.26.3-alpine@sha256:1eadbb07820339e8bbfed18c771691970baee292ec4ab2558f1453d26153e22d"; else echo "nginx:1.26.0-alpine"; fi
    exit 0 ;;
  "logs "*) printf '%s\\n' "$STUB_DD_LOG"; exit 0 ;;
  "pull busybox:stable")
    if [ "$STUB_HELPER_PULL_FAIL" = "1" ]; then echo "helper unavailable" >&2; exit 1; fi
    exit 0 ;;
  "run --rm "*--post-data*) touch "$STUB_LOG.updated.direct"; echo accepted; exit 0 ;;
  "run --rm "*)
    STUB_TARGET_NAME="$(grep -o -- '--name dd-engine-direct-[^ ]*-target' "$STUB_LOG" | head -1 | cut -d' ' -f2)"
    echo '{"data":[{"id":"abc","name":"'"$STUB_TARGET_NAME"'","updateAvailable":true,"result":{"tag":"1.26.3-alpine"}}]}'
    exit 0 ;;
  "exec -e SMOKE_AUTH="*" sh -c "*--post-data*) touch "$STUB_LOG.updated.$4"; echo accepted; exit 0 ;;
  "exec "*" sh -c "*)
    if [ "$STUB_LIST_EMPTY" = "1" ]; then echo '{"data":[]}'; else
      echo '{"data":[{"id":"abc","name":"smoke-target","updateAvailable":true,"result":{"tag":"1.26.3-alpine"}}]}'
    fi
    exit 0 ;;
esac
exit 0
`;

async function run(args, env = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'drydock-engine-smoke-'));
  try {
    const log = join(dir, 'docker.log');
    await writeFile(log, '');
    await writeFile(join(dir, 'docker'), FAKE_DOCKER);
    await chmod(join(dir, 'docker'), 0o755);
    if (env.STUB_NODE_FAIL === '1') {
      await writeFile(join(dir, 'node'), '#!/bin/sh\nexit 1\n');
      await chmod(join(dir, 'node'), 0o755);
    }
    const fullEnv = {
      ...process.env,
      STUB_LOG: log,
      STUB_DAEMON_DOWN: '0',
      STUB_UPDATED: '1',
      STUB_LIST_EMPTY: '0',
      STUB_DD_LOG: 'drydock started',
      ENGINE_SMOKE_DAEMON_TIMEOUT: '1',
      ENGINE_SMOKE_CHECK_TIMEOUT: '1',
      ENGINE_SMOKE_POLL_INTERVAL: '1',
      PATH: `${dir}:${process.env.PATH}`,
      ...env,
    };
    let result;
    try {
      const { stdout, stderr } = await execFileAsync('bash', [scriptPath, ...args], {
        env: fullEnv,
      });
      result = { code: 0, stdout, stderr };
    } catch (error) {
      result = { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
    }
    return { ...result, calls: (await readFile(log, 'utf8')).split('\n').filter(Boolean) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const dindRuns = (calls) => calls.filter((line) => line.startsWith('run -d --privileged '));

test('refuses to run without --image and starts no engine', async () => {
  const result = await run(['27']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--image .* is required/u);
  assert.deepEqual(result.calls, []);
});

test('rejects a version that is not a number', async () => {
  const result = await run(['--image', IMAGE, 'latest']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Not a Docker Engine version: latest/u);
});

test('defaults to engines 24 through 29 and bakes in no drydock image', async () => {
  const source = await readFile(scriptPath, 'utf8');
  assert.doesNotMatch(source, /codeswhat\/drydock/u);
  assert.doesNotMatch(source, /\d+\.\d+\.\d+-rc/u);

  const result = await run(['--image', IMAGE]);
  assert.equal(result.code, 0, result.stderr);
  const images = dindRuns(result.calls).map((line) => line.match(/docker:(\d+)-dind/u)?.[1]);
  assert.deepEqual(images, ['24', '25', '26', '27', '28', '29']);
});

test('adds the iptables raw workaround only for 28 and later, the classic store only for 29', async () => {
  const result = await run(['--image', IMAGE, '27', '28', '29']);
  assert.equal(result.code, 0, result.stderr);
  const [v27, v28, v29] = dindRuns(result.calls);
  for (const line of [v27, v28, v29]) {
    assert.match(line, /-e DOCKER_TLS_CERTDIR= /u);
    assert.match(line, /--storage-driver=vfs/u);
    assert.match(line, /dev\.codeswhat\.drydock\.engine-smoke=/u);
  }
  assert.doesNotMatch(v27, /DOCKER_INSECURE_NO_IPTABLES_RAW/u);
  assert.doesNotMatch(v27, /containerd-snapshotter/u);
  assert.match(v28, /-e DOCKER_INSECURE_NO_IPTABLES_RAW=1/u);
  assert.doesNotMatch(v28, /containerd-snapshotter/u);
  assert.match(v29, /-e DOCKER_INSECURE_NO_IPTABLES_RAW=1/u);
  assert.match(v29, /--feature containerd-snapshotter=false/u);
});

test('configures a Docker action with DD_ACTION_ and never DD_TRIGGER_', async () => {
  const result = await run(['--image', IMAGE, '27']);
  const joined = result.calls.join('\n');
  assert.match(joined, /DD_ACTION_DOCKER_SMOKE_/u);
  assert.match(joined, /DD_WATCHER_LOCAL_WATCHBYDEFAULT=false/u);
  assert.doesNotMatch(joined, /DD_TRIGGER_/u);
});

test('prints a Markdown table and one machine-readable line per version', async () => {
  const result = await run(['--image', IMAGE, '26', '27']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stdout,
    /\| Requested \| Server \| API \| Min API \| Watch \| Update \| Note \|\n\| --- \| --- \| --- \| --- \| --- \| --- \| --- \|\n/u,
  );
  assert.match(result.stdout, /^\| 26 \| 27\.3\.1 \| 1\.47 \| 1\.24 \| PASS \| PASS \| - \|$/mu);
  assert.match(
    result.stdout,
    /^RESULT version=27 server=27\.3\.1 api=1\.47 min_api=1\.24 watch=PASS update=PASS status=ok digest=\S+ note=""$/mu,
  );
});

test('a failed check is FAIL, exits 1, still tears the engine down and moves on', async () => {
  const result = await run(['--image', IMAGE, '26', '27'], { STUB_LIST_EMPTY: '1' });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /^\| 26 \|.*\| FAIL \| FAIL \|/mu);
  assert.match(result.stdout, /^\| 27 \|.*\| FAIL \| FAIL \|/mu);
  assert.equal(dindRuns(result.calls).length, 2);
  assert.ok(result.calls.some((line) => line.startsWith('rm -f -v ')));
  assert.ok(result.calls.some((line) => line.startsWith('volume rm ')));
  assert.ok(result.calls.includes('rmi docker:26-dind'));
  assert.ok(result.calls.includes('rmi docker:27-dind'));
});

test('an update that never lands is FAIL on the update path only', async () => {
  const result = await run(['--image', IMAGE, '27'], { STUB_UPDATED: '0' });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /^\| 27 \|.*\| PASS \| FAIL \| target did not move/mu);
});

test('a stopped replacement with the expected image fails the update check', async () => {
  const result = await run(['--image', IMAGE, '27'], { STUB_TARGET_STOPPED: '1' });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /^\| 27 \|.*\| PASS \| FAIL \| target did not move/mu);
});

test('direct mode reports UNVERIFIED if the API probe image cannot be pulled', async () => {
  const result = await run(['--image', IMAGE, '--direct'], { STUB_HELPER_PULL_FAIL: '1' });
  assert.equal(result.code, 3);
  assert.match(result.stdout, /watch=UNVERIFIED update=UNVERIFIED.*helper unavailable/u);
  assert.ok(result.calls.includes('pull busybox:stable'));
  assert.ok(!result.calls.some((line) => line.startsWith('run --rm ')));
});

test('a docker API version error in the drydock log is FAIL', async () => {
  const result = await run(['--image', IMAGE, '24'], {
    STUB_DD_LOG: 'Error: client version 1.44 is too old. Minimum supported API version is 1.45',
  });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /^\| 24 \|.*\| FAIL \| FAIL \| docker API version error/mu);
});

test('an engine that never starts is UNVERIFIED, exits 3 as nothing was verified, and is cleaned up', async () => {
  const result = await run(['--image', IMAGE, '29'], { STUB_DAEMON_DOWN: '1' });
  assert.equal(result.code, 3, result.stderr);
  assert.match(
    result.stdout,
    /^\| 29 \| - \| - \| - \| UNVERIFIED \| UNVERIFIED \| nested engine never became ready/mu,
  );
  assert.match(result.stdout, /status=unverified/u);
  assert.match(result.stderr, /UNVERIFIED/u);
  assert.ok(result.calls.some((line) => line.startsWith('rm -f -v ')));
  assert.ok(result.calls.includes('rmi docker:29-dind'));
});

test('a credential generation failure exits 2, not 1', async () => {
  const result = await run(['--image', IMAGE, '29'], { STUB_NODE_FAIL: '1' });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /Could not run scripts\/qa-credentials\.mjs/u);
});

test('FAIL outranks UNVERIFIED in the exit code', async () => {
  const result = await run(['--image', IMAGE, '27'], { STUB_UPDATED: '0' });
  assert.equal(result.code, 1);
});

test('--direct uses the current engine, a distinct name prefix and the labelled cleanup', async () => {
  const result = await run(['--image', IMAGE, '--direct']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(dindRuns(result.calls).length, 0);
  assert.ok(result.calls.some((line) => /--name dd-engine-direct-\S+-target /u.test(line)));
  assert.ok(result.calls.some((line) => /--name dd-engine-direct-\S+-drydock /u.test(line)));
  assert.ok(result.calls.some((line) => line.startsWith('rm -f -v ')));
});
