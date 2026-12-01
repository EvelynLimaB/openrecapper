'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const statePath = process.env.OCR_FAKE_STATE;
const logPath = process.env.OCR_FAKE_LOG;

if (!statePath || !logPath) {
  process.stderr.write('fake-podman: OCR_FAKE_STATE/OCR_FAKE_LOG not set\n');
  process.exit(90);
}

const argv = process.argv.slice(2);
fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ts: Date.now(), argv }) + '\n');

function readState() {
  try {
    const raw = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function writeState(state) {
  fs.writeFileSync(statePath, JSON.stringify(state));
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const state = readState();
const command = argv[0] || '';

if (command === 'info') {
  if (state.infoDelayMs) sleep(state.infoDelayMs);
  if (state.infoOk) {
    process.stdout.write('amd64\n');
    process.exit(0);
  }
  process.stderr.write('Cannot connect to Podman. fake\n');
  process.exit(125);
}

if (command === 'machine' && argv[1] === 'start') {
  if (state.machineStartEffect) {
    const next = readState();
    next.infoOk = true;
    writeState(next);
    process.exit(0);
  }
  process.stderr.write('fake: machine start failed\n');
  process.exit(125);
}

if (command === 'inspect') {
  // All descendants below are `detached: true`: on Windows a non-detached
  // child is tied to its parent, so it would die exactly when the fake exits
  // and could never model a helper that outlives the command.
  // Hold one of the pipes open through a descendant. Used to prove that pipe
  // draining is bounded by the global deadline.
  if (state.holdStdio && !state.heldPid) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},120000)'], {
      stdio: [
        'ignore',
        state.holdStdio === 'stdout' ? 'inherit' : 'ignore',
        state.holdStdio === 'stderr' ? 'inherit' : 'ignore',
      ],
      detached: true,
    });
    const next = readState();
    next.heldPid = child.pid;
    writeState(next);
    fs.writeFileSync(path.join(path.dirname(statePath), 'held.pid'), String(child.pid));
  }

  // Descendant that finishes on its own shortly after the root exits.
  if (state.spawnShortLivedOnInspect && !state.shortLivedPid) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},400)'], {
      stdio: 'ignore',
      detached: true,
    });
    const next = readState();
    next.shortLivedPid = child.pid;
    writeState(next);
    fs.writeFileSync(path.join(path.dirname(statePath), 'shortlived.pid'), String(child.pid));
  }

  // Descendant that outlives the root. On a successful run the job object is
  // only closed, so this child must still be alive afterwards; on failure the
  // job is terminated and it must be gone.
  if (state.spawnDetachedOnInspect && !state.detachedPid) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},120000)'], {
      stdio: 'ignore',
      detached: true,
    });
    const next = readState();
    next.detachedPid = child.pid;
    writeState(next);
    fs.writeFileSync(path.join(path.dirname(statePath), 'detached.pid'), String(child.pid));
  }

  // Spawn the descendant BEFORE any artificial delay: the timeout test kills
  // this process while it is sleeping, and the child must already exist.
  if (state.spawnOnInspect && !state.spawnedPid) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},120000)'], {
      stdio: 'ignore',
      detached: true,
    });
    const next = readState();
    next.spawnedPid = child.pid;
    writeState(next);
    fs.writeFileSync(path.join(path.dirname(statePath), 'child.pid'), String(child.pid));
  }

  if (state.inspectDelayMs) sleep(state.inspectDelayMs);

  const joined = argv.join(' ');

  if (joined.indexOf('State.Health') >= 0) {
    process.stdout.write((state.health || 'none') + '\n');
    process.exit(0);
  }

  if (!state.containerExists) {
    process.stderr.write('fake: no such container\n');
    process.exit(125);
  }

  if (joined.indexOf('State.Running') >= 0) {
    process.stdout.write((state.containerRunning ? 'true' : 'false') + '\n');
    process.exit(0);
  }

  process.stdout.write('unknown\n');
  process.exit(0);
}

if (command === 'start') {
  if (state.startDelayMs) sleep(state.startDelayMs);
  if (state.containerStartEffect) {
    const next = readState();
    next.containerRunning = true;
    writeState(next);
    process.exit(0);
  }
  process.stderr.write('fake: start failed\n');
  process.exit(125);
}

process.exit(0);
