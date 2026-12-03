const fs = require('node:fs');
const path = require('node:path');

const MIGRATIONS_DIR = path.resolve(__dirname, '../scripts/migrations');

function listMigrationFiles(directory = MIGRATIONS_DIR) {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((f) => !f.startsWith('.') && f.toLowerCase().endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));
}

module.exports = { MIGRATIONS_DIR, listMigrationFiles };
