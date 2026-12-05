import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

// Execute the actual workflow step against a disposable local remote, without
// network credentials or writes to the production repository.
const workflow = readFileSync(new URL('../.github/workflows/civicsignal-311.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const publishing = workflow.split('      - name: Publish reporting tables')[1]
  .split('        run: |\n')[1].split('\n')
  .map(line => line.startsWith('          ') ? line.slice(10) : line).join('\n');
const bash = process.platform === 'win32'
  ? join(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash';
const root = mkdtempSync(join(tmpdir(), 'civic-publish-'));
const remote = join(root, 'remote.git');
const seed = join(root, 'seed');
const tables = ['snapshot.json', 'demand.csv', 'backtest.csv', 'model-metrics.csv'];

function git(cwd, ...args) {
  const result = spawnSync('git', args, {cwd, encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function posix(path) {
  if (process.platform !== 'win32') return path;
  const result = spawnSync(bash, ['-c', 'cygpath -u "$1"', '_', path], {encoding:'utf8'});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function publish(label, value, script=publishing) {
  const checkout = join(root, label);
  git(root, 'clone', '--branch', 'main', remote, checkout);
  const output = join(checkout, 'public-data');
  const runner = join(root, `${label}-runner`);
  mkdirSync(output);
  mkdirSync(runner);
  for (const name of tables) writeFileSync(join(output, name), value);
  return spawnSync(bash, ['--noprofile', '--norc', '-c', script], {
    cwd:checkout, encoding:'utf8', env:{...process.env, RUNNER_TEMP:posix(runner)},
  });
}
function remoteHead() { return git(root, '--git-dir', remote, 'rev-parse', 'refs/heads/civicsignal-data'); }

test('publishing creates the data branch, updates it from another worktree, and skips unchanged tables', () => {
  git(root, 'init', '--bare', remote);
  mkdirSync(seed);
  git(seed, 'init', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), 'Source checkout fixture\n');
  git(seed, 'add', 'README.md');
  git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Seed source branch');
  git(seed, 'remote', 'add', 'origin', remote);
  git(seed, 'push', 'origin', 'main');

  const first = publish('first-run', 'first snapshot\n');
  assert.equal(first.status, 0, first.stderr);
  const initial = remoteHead();
  const original = publishing.replace(
    'git -C "$data_worktree" switch -c "$branch" "refs/remotes/origin/$branch"',
    'git -C "$data_worktree" switch -c "$branch" FETCH_HEAD');
  const broken = publish('old-repeat-run', 'second snapshot\n', original);
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /invalid reference: FETCH_HEAD/);
  assert.equal(remoteHead(), initial, 'a failed checkout must not alter published data');

  const repeat = publish('repeat-run', 'second snapshot\n');
  assert.equal(repeat.status, 0, repeat.stderr);
  const updated = remoteHead();
  assert.notEqual(updated, initial);
  assert.equal(git(root, '--git-dir', remote, 'rev-parse', `${updated}^`), initial, 'preserve data-branch history');
  for (const name of tables) {
    assert.equal(git(root, '--git-dir', remote, 'show', `civicsignal-data:${name}`), 'second snapshot');
  }

  const unchanged = publish('unchanged-run', 'second snapshot\n');
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(remoteHead(), updated, 'unchanged outputs must not create another commit');
});
