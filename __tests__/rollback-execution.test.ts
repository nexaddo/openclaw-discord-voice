import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('rollback executable', () => {
  let directory: string;
  let statePath: string;
  let dockerLog: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'voice-rollback-'));
    statePath = join(directory, 'state.json');
    dockerLog = join(directory, 'docker.log');
    writeFileSync(statePath, JSON.stringify({ current: 'abcdef1', previous: 'abcdef2' }));
    writeFileSync(
      join(directory, 'docker'),
      [
        '#!/bin/bash',
        'echo "$*" >> "$DOCKER_LOG"',
        'case "$1 $2" in',
        '  "container inspect")',
        '    if [[ "$4" == *Running* ]]; then echo true; else echo original-container; fi ;;',
        '  "create "*) echo candidate-container ;;',
        'esac',
      ].join('\n'),
      { mode: 0o700 },
    );
    writeFileSync(join(directory, 'curl'), '#!/bin/bash\nprintf "%s" "$PROBE_STATUS"\n', { mode: 0o700 });
    writeFileSync(join(directory, 'sleep'), '#!/bin/bash\nexit 0\n', { mode: 0o700 });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  function rollback(probeStatus: string) {
    return spawnSync(resolve('scripts/rollback.sh'), ['dev'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        DOCKER_LOG: dockerLog,
        PROBE_STATUS: probeStatus,
        ROLLBACK_IMAGE_FILE: statePath,
      },
    });
  }

  it('records the previous image as current only after its health check passes', () => {
    const result = rollback('200');
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ current: 'abcdef2', previous: 'abcdef1' });
    expect(readFileSync(dockerLog, 'utf8')).toContain('rm original-container');
  });

  it('returns failure, leaves state unchanged, and restores the original when health checks are exhausted', () => {
    const result = rollback('503');
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Health check failed');
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({ current: 'abcdef1', previous: 'abcdef2' });
    expect(readFileSync(dockerLog, 'utf8')).toContain(
      'rm -f candidate-container\nrename original-container discord-voice-app\nstart original-container',
    );
  });
});
