#!/usr/bin/env node
/**
 * Seed Shooter commerce by invoking Aqueduct Platform's generic object-graph seeder
 * with Shooter-owned catalog data.
 */
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shooterBackend = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(shooterBackend, '../../..');
const platformBackend = path.join(workspaceRoot, 'Aqueduct Platform', 'backend');
const seedFile = path.join(shooterBackend, 'data', 'commerce-catalog.seed.json');

const result = spawnSync('npx', ['tsx', 'scripts/object-graph-v2-commerce-seed.ts'], {
  cwd: platformBackend,
  env: {
    ...process.env,
    COMMERCE_SEED_FILE: seedFile,
  },
  shell: process.platform === 'win32',
  stdio: 'inherit',
});

process.exit(result.status ?? 1);
