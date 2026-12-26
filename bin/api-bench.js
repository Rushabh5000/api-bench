#!/usr/bin/env node
'use strict';

const http  = require('http');
const https = require('https');

const VERSION = '1.0.1';

// ─── ANSI ─────────────────────────────────────────────────────────────────────
const isTTY  = process.stdout.isTTY;
const c      = (code, t) => isTTY ? `\x1b[${code}m${t}\x1b[0m` : t;
const bold   = t => c('1',  t);
const dim    = t => c('2',  t);
const red    = t => c('31', t);
const green  = t => c('32', t);
const yellow = t => c('33', t);
const cyan   = t => c('36', t);

// ─── Stats helpers ────────────────────────────────────────────────────────────
function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.floor((p / 100) * sortedArr.length));
  return sortedArr[idx];
}

function fmtNum(n) {
  return n.toLocaleString();
}

function fmtMs(ms) {
  if (ms < 1)   return `${(ms * 1000).toFixed(0)}µs`;
  if (ms < 100) return `${ms.toFixed(1)}ms`;
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function fmtBytes(b) {
  if (b < 1024)      return `${b}B`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} kB`;
  return `${(b / 1024 ** 2).toFixed(2)} MB`;
}

// ─── Single request ───────────────────────────────────────────────────────────
function makeRequest(urlStr, opts) {
  return new Promise(resolve => {
    let parsed;
    try { parsed = new URL(urlStr); } catch { return resolve({ ok: false, code: 'BAD_URL', latency: 0, bytes: 0 }); }

    const lib = parsed.protocol === 'https:' ? https : http;
    const reqOpts = {
      hostname: parsed.hostname,
      port:     parsed.port,
      path:     parsed.pathname + parsed.search,
      method:   opts.method || 'GET',
      headers:  opts.headers || {},
      agent:    opts.agent,
      timeout:  opts.timeout || 30000,
    };

    const start = process.hrtime.bigint();

    const req = lib.request(reqOpts, res => {
      let bytes = 0;
      res.on('data', chunk => { bytes += chunk.length; });
      res.on('end', () => {
        const end = process.hrtime.bigint();
        const latency = Number(end - start) / 1e6;
        resolve({ ok: res.statusCode < 500, status: res.statusCode, latency, bytes });
      });
      res.on('error', () => {
        const end = process.hrtime.bigint();
        resolve({ ok: false, code: 'RES_ERROR', latency: Number(end - start) / 1e6, bytes });
      });
    });

    req.on('error', err => {
      const end = process.hrtime.bigint();
      resolve({ ok: false, code: err.code || 'ERR', latency: Number(end - start) / 1e6, bytes: 0 });
    });

    req.on('timeout', () => {
      req.destroy();
      const end = process.hrtime.bigint();
      resolve({ ok: false, code: 'TIMEOUT', latency: Number(end - start) / 1e6, bytes: 0 });
    });

    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// ─── Run the benchmark ────────────────────────────────────────────────────────
async function runBenchmark({ url, duration, concurrency, headers, method, body, warmup }) {
  const isHttps = new URL(url).protocol === 'https:';
  const agent = isHttps
    ? new https.Agent({ keepAlive: true, maxSockets: concurrency })
    : new http.Agent({ keepAlive: true, maxSockets: concurrency });

  const baseOpts = { method, headers, body, agent, timeout: 30000 };

  // Warmup
  if (warmup > 0) {
    const warmupTasks = [];
    for (let i = 0; i < warmup; i++) warmupTasks.push(makeRequest(url, baseOpts));
    await Promise.all(warmupTasks);
  }

  const results = {
    latencies: [],
    statusCounts: {},
    errorCounts: {},
    totalBytes:  0,
    requests:    0,
    errors:      0,
  };

  const endTime = Date.now() + duration * 1000;
  const startTime = Date.now();
  let lastPrintTime = startTime;

  // Worker loop
  async function worker() {
    while (Date.now() < endTime) {
      const res = await makeRequest(url, baseOpts);
      results.requests++;
      results.latencies.push(res.latency);
      results.totalBytes += res.bytes;
      if (res.status !== undefined) {
        results.statusCounts[res.status] = (results.statusCounts[res.status] || 0) + 1;
      }
      if (!res.ok) {
        results.errors++;
        const errKey = res.code || `HTTP ${res.status}`;
        results.errorCounts[errKey] = (results.errorCounts[errKey] || 0) + 1;
      }

      // Print progress every 500ms
      if (Date.now() - lastPrintTime > 500 && isTTY) {
        lastPrintTime = Date.now();
        const elapsed = (Date.now() - startTime) / 1000;
        const rps = results.requests / elapsed;
        process.stdout.write(`\r  ${dim('Running...')}  ${fmtNum(results.requests)} reqs  ·  ${fmtNum(Math.round(rps))} rps  ·  ${results.errors > 0 ? red(`${results.errors} err`) : green('0 err')}     `);
      }
    }
  }

  const workers = [];
  for (let i = 0; i < concurrency; i++) workers.push(worker());
  await Promise.all(workers);

  if (isTTY) process.stdout.write('\r' + ' '.repeat(80) + '\r');

  const totalTime = (Date.now() - startTime) / 1000;
  return { ...results, totalTime };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────
const args        = process.argv.slice(2);
const VALUE_FLAGS = new Set(['-c', '--concurrency', '-d', '--duration', '-H', '--header', '-X', '--method', '-b', '--body', '--warmup', '--timeout']);

function getFlag(...names) {
  for (const f of names) { const i = args.indexOf(f); if (i !== -1) return args[i + 1]; }
  return null;
}
function getAllFlags(...names) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (names.includes(args[i])) out.push(args[i + 1]);
  }
  return out;
}
function hasFlag(...names) { return names.some(f => args.includes(f)); }

const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('-')) {
    if (VALUE_FLAGS.has(args[i])) i++;
  } else positional.push(args[i]);
}

if (hasFlag('--version', '-v')) {
  console.log(`api-bench v${VERSION}`); process.exit(0);
}

if (hasFlag('--help', '-h') || !positional.length) {
  console.log(`
${bold('api-bench')} — Lightweight HTTP load benchmark with percentile latencies, zero deps

${bold('USAGE')}
  api-bench <url> [options]

${bold('OPTIONS')}
  -c, --concurrency <N>  Parallel connections (default: 10)
  -d, --duration <sec>   Duration in seconds (default: 10)
  -X, --method <method>  HTTP method (default: GET)
  -H, --header <header>  Add a header (repeatable): -H "Authorization: Bearer xxx"
  -b, --body <data>      Request body (string or @path/to/file)
  --warmup <N>           Warmup requests before measuring (default: 10)
  --timeout <ms>         Per-request timeout (default: 30000)
  --json                 JSON output (no progress display)
  --version              Show version

${bold('EXAMPLES')}
  api-bench http://localhost:3000/
  api-bench https://api.example.com/health -c 50 -d 30
  api-bench http://localhost/auth -X POST -H "Content-Type: application/json" -b '{"user":"a"}'
  api-bench http://localhost/api -b @payload.json
`);
  process.exit(positional.length ? 0 : 1);
}

const url         = positional[0];
const concurrency = parseInt(getFlag('-c', '--concurrency') || '10', 10);
const duration    = parseInt(getFlag('-d', '--duration')    || '10', 10);
const method      = (getFlag('-X', '--method') || 'GET').toUpperCase();
const headerFlags = getAllFlags('-H', '--header');
const bodyFlag    = getFlag('-b', '--body');
const warmup      = parseInt(getFlag('--warmup') || '10', 10);
const timeout     = parseInt(getFlag('--timeout') || '30000', 10);
const asJson      = hasFlag('--json');

try { new URL(url); } catch {
  console.error(red(`\nInvalid URL: ${url}\n`)); process.exit(1);
}

const headers = {};
for (const h of headerFlags) {
  const idx = h.indexOf(':');
  if (idx === -1) { console.error(red(`Bad header: ${h}`)); process.exit(1); }
  headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim();
}

let body = bodyFlag;
if (body && body.startsWith('@')) {
  const fs = require('fs');
  body = fs.readFileSync(body.slice(1), 'utf8');
}
if (body && !headers['Content-Type'] && !headers['content-type']) {
  if (body.trim().startsWith('{') || body.trim().startsWith('[')) {
    headers['Content-Type'] = 'application/json';
  }
}
if (body && !headers['Content-Length']) {
  headers['Content-Length'] = Buffer.byteLength(body);
}

if (!asJson) {
  console.log(`\n${bold('api-bench')}  ${cyan(method)} ${url}`);
  console.log(dim(`  ${concurrency} conn  ·  ${duration}s  ·  warmup ${warmup} req`));
  console.log();
}

(async () => {
  const r = await runBenchmark({ url, duration, concurrency, headers, method, body, warmup });

  const sortedLatencies = [...r.latencies].sort((a, b) => a - b);
  const avg = r.latencies.reduce((s, n) => s + n, 0) / r.latencies.length || 0;
  const p50 = percentile(sortedLatencies, 50);
  const p90 = percentile(sortedLatencies, 90);
  const p95 = percentile(sortedLatencies, 95);
  const p99 = percentile(sortedLatencies, 99);
  const max = sortedLatencies[sortedLatencies.length - 1] || 0;
  const min = sortedLatencies[0] || 0;
  const rps = r.requests / r.totalTime;
  const throughput = r.totalBytes / r.totalTime;

  if (asJson) {
    console.log(JSON.stringify({
      url, method, concurrency, duration_s: r.totalTime,
      requests: r.requests, errors: r.errors,
      rps, latency_ms: { min, avg, p50, p90, p95, p99, max },
      status: r.statusCounts, error_codes: r.errorCounts,
      throughput_bytes_per_sec: throughput,
    }, null, 2));
    process.exit(0);
  }

  console.log(`${bold('Results')}`);
  console.log();
  console.log(`  ${'Requests'.padEnd(18)}${bold(fmtNum(r.requests))}  ${dim(`in ${r.totalTime.toFixed(2)}s`)}`);
  console.log(`  ${'Requests/sec'.padEnd(18)}${bold(fmtNum(Math.round(rps)))}`);
  console.log(`  ${'Throughput'.padEnd(18)}${bold(fmtBytes(throughput))}/s`);
  console.log(`  ${'Errors'.padEnd(18)}${r.errors > 0 ? red(fmtNum(r.errors)) : green('0')}  ${dim(`(${((r.errors / r.requests) * 100).toFixed(1)}%)`)}`);
  console.log();
  console.log(`${bold('Latency')}`);
  console.log();
  console.log(`  ${'min'.padEnd(8)}${fmtMs(min)}`);
  console.log(`  ${'avg'.padEnd(8)}${fmtMs(avg)}`);
  console.log(`  ${'p50'.padEnd(8)}${fmtMs(p50)}`);
  console.log(`  ${'p90'.padEnd(8)}${fmtMs(p90)}`);
  console.log(`  ${'p95'.padEnd(8)}${yellow(fmtMs(p95))}`);
  console.log(`  ${'p99'.padEnd(8)}${red(fmtMs(p99))}`);
  console.log(`  ${'max'.padEnd(8)}${fmtMs(max)}`);
  console.log();

  if (Object.keys(r.statusCounts).length > 0) {
    console.log(`${bold('Status Codes')}`);
    console.log();
    for (const [code, count] of Object.entries(r.statusCounts).sort()) {
      const codeNum = parseInt(code, 10);
      const colored = codeNum >= 500 ? red(code) : codeNum >= 400 ? yellow(code) : green(code);
      const pct = ((count / r.requests) * 100).toFixed(1);
      console.log(`  ${colored.padEnd(15)}${fmtNum(count)}  ${dim(`(${pct}%)`)}`);
    }
    console.log();
  }

  if (Object.keys(r.errorCounts).length > 0) {
    console.log(`${bold('Errors')}`);
    console.log();
    for (const [code, count] of Object.entries(r.errorCounts).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${red(code.padEnd(15))}${fmtNum(count)}`);
    }
    console.log();
  }

  process.exit(0);
})().catch(err => {
  console.error(red(`
api-bench: ${err && err.message ? err.message : err}
`));
  process.exit(1);
});
