#!/usr/bin/env node
// Read a password from stdin. Do not pass it as a command-line argument.
const { randomBytes, scryptSync } = require('node:crypto');
let chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', () => {
  const password = Buffer.concat(chunks);
  chunks = [];
  if (password.length === 0 || password.length > 256) {
    password.fill(0);
    console.error('Password must contain 1 to 256 UTF-8 bytes.');
    process.exitCode = 1;
    return;
  }
  const salt = randomBytes(16);
  const digest = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  password.fill(0);
  console.log(`scrypt$${salt.toString('base64url')}$${digest.toString('base64url')}`);
  digest.fill(0);
});
