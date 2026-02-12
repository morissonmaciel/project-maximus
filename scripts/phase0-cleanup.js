#!/usr/bin/env node
/**
 * Phase 0: Simple Cleanup Script
 * 
 * Deletes the global memory.db file to start fresh.
 * 
 * Usage:
 *   node scripts/phase0-cleanup.js
 */

import fs from 'node:fs';
import path from 'node:path';

const HOME_DIR = process.env.HOME || process.cwd();
const DB_PATH = path.join(HOME_DIR, '.maximus', 'memory.db');
const WAL_PATH = `${DB_PATH}-wal`;
const SHM_PATH = `${DB_PATH}-shm`;

console.log('Phase 0: Cleanup global memory.db');
console.log('=====================================');

// Delete main database file
if (fs.existsSync(DB_PATH)) {
  fs.unlinkSync(DB_PATH);
  console.log(`✅ Deleted: ${DB_PATH}`);
} else {
  console.log(`⚠️  Not found: ${DB_PATH}`);
}

// Delete WAL file
if (fs.existsSync(WAL_PATH)) {
  fs.unlinkSync(WAL_PATH);
  console.log(`✅ Deleted: ${WAL_PATH}`);
}

// Delete SHM file
if (fs.existsSync(SHM_PATH)) {
  fs.unlinkSync(SHM_PATH);
  console.log(`✅ Deleted: ${SHM_PATH}`);
}

console.log('\n✅ Cleanup complete. Gateway will create fresh memory.db on next startup.');
