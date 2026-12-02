import { mkdirSync, writeFileSync, renameSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { logEvent, errorDetails } from './logging.js';

export class JobStore {
  constructor(directory, { maxRecords = 100 } = {}) {
    this.directory = directory; this.maxRecords = maxRecords;
    mkdirSync(directory, { recursive: true });
  }
  path(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid task ID');
    return join(this.directory, `${id}.json`);
  }
  save(job) {
    const path = this.path(job.id);
    const record = { id: job.id, status: job.status, createdAt: job.createdAt, input: job.input, progress: job.progress, result: job.result };
    writeFileSync(`${path}.tmp`, JSON.stringify(record), { encoding: 'utf8', mode: 0o600, flush: true });
    renameSync(`${path}.tmp`, path);
  }
  load() {
    const records = [];
    for (const file of readdirSync(this.directory).filter(f => /^[a-f0-9-]{36}\.json$/.test(f))) {
      let job;
      try {
        job = JSON.parse(readFileSync(join(this.directory, file), 'utf8'));
        if (`${job.id}.json` !== file || !Array.isArray(job.progress) || typeof job.createdAt !== 'string') throw new Error('Invalid record');
      } catch (error) {
        // Preserve damaged files for inspection rather than silently deleting them.
        logEvent('task_recovery_failed', errorDetails(error), 'error'); continue;
      }
      if (job.status === 'running') {
        logEvent('task_recovered', { taskId: job.id, status: 'interrupted', reason: 'server_restart' });
        job.status = 'interrupted';
        job.result = { status: 'interrupted', answer: 'Task interrupted by a server restart.', limitations: ['Resubmit to run again; interrupted model calls are not replayed.'], events: job.progress };
        this.save(job);
      }
      records.push(job);
    }
    records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const retained = records.slice(-this.maxRecords);
    for (const record of records.slice(0, Math.max(0, records.length - this.maxRecords))) this.remove(record.id);
    return retained;
  }
  remove(id) { unlinkSync(this.path(id)); }
}
