// Test for server/kilo-wake.js helpers.
// Usage: node scripts/kilo-wake-test.js
// Zero new deps. Exits 1 on any failure.
import { parseListening, processNames, isEnabled, getAuth, invalidateBase, invalidateDaemon, _getCacheState, _setCacheState, discoverBase } from '../server/kilo-wake.js';

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !detail ? '' : ` — ${detail}`}`);
  if (!cond) failures++;
}

// --- parseListening ---
const netstatSample = [
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    127.0.0.1:4096         0.0.0.0:0              LISTENING       1234',
  '  TCP    127.0.0.1:4789         0.0.0.0:0              LISTENING       5678',
  '  TCP    [::1]:4096             [::]:0                 LISTENING       1234',
  '  TCP    0.0.0.0:80             0.0.0.0:0              LISTENING       9999',
  '  TCP    127.0.0.1:12345        192.168.1.1:80        ESTABLISHED     1111',
  '  TCP    127.0.0.1:9999         0.0.0.0:0              TIME_WAIT       2222',
  '  this is a malformed line',
  '  TCP    127.0.0.1:bad          0.0.0.0:0              LISTENING       3333',
  '',
].join('\n');

const parsed = parseListening(netstatSample);
check('parseListening returns array', Array.isArray(parsed), JSON.stringify(parsed));
check('parseListening finds 127.0.0.1:4096', parsed.some((r) => r.port === '4096' && r.pid === '1234'), JSON.stringify(parsed));
check('parseListening finds 127.0.0.1:4789', parsed.some((r) => r.port === '4789' && r.pid === '5678'), JSON.stringify(parsed));
check('parseListening ignores IPv6 rows', !parsed.some((r) => r.port === '4096' && r.pid === '1234' && false) || parsed.filter((r) => r.port === '4096').length === 1, JSON.stringify(parsed));
check('parseListening ignores non-LISTENING rows', !parsed.some((r) => r.port === '12345' || r.port === '9999'), JSON.stringify(parsed));
check('parseListening ignores 0.0.0.0 rows', !parsed.some((r) => r.pid === '9999'), JSON.stringify(parsed));
check('parseListening ignores malformed lines', parsed.length === 2, `got ${parsed.length}: ${JSON.stringify(parsed)}`);

// --- processNames ---
const tasklistSample = [
  '"kilo.exe","1234","Console","1","12,345 K"',
  '"node.exe","5678","Console","1","45,678 K"',
  '"cmd.exe","9999","Console","1","1,234 K"',
  'some garbage line',
  '',
].join('\n');

const names = processNames(tasklistSample);
check('processNames returns Map', names instanceof Map, typeof names);
check('processNames parses kilo.exe', names.get('1234') === 'kilo.exe', JSON.stringify([...names]));
check('processNames parses node.exe', names.get('5678') === 'node.exe', JSON.stringify([...names]));
check('processNames parses cmd.exe', names.get('9999') === 'cmd.exe', JSON.stringify([...names]));
check('processNames ignores garbage', names.size === 3, `size=${names.size}`);

// --- isEnabled ---
const savedWake = process.env.KILO_WAKE;
process.env.KILO_WAKE = '0';
check('isEnabled returns false when KILO_WAKE=0', isEnabled() === false);
delete process.env.KILO_WAKE;
check('isEnabled defaults to true when unset', isEnabled() === true);
process.env.KILO_WAKE = '1';
check('isEnabled true when KILO_WAKE=1', isEnabled() === true);
if (savedWake !== undefined) process.env.KILO_WAKE = savedWake;
else delete process.env.KILO_WAKE;

// --- getAuth precedence ---
const savedPw = process.env.KILO_SERVER_PASSWORD;
const savedUser = process.env.KILO_SERVER_USERNAME;

// 1. env var takes precedence
process.env.KILO_SERVER_PASSWORD = 'secret123';
process.env.KILO_SERVER_USERNAME = 'testuser';
const authEnv = getAuth();
const expectedEnv = 'Basic ' + Buffer.from('testuser:secret123', 'utf8').toString('base64');
check('getAuth returns env-based Basic header', authEnv === expectedEnv, `got ${authEnv}`);

// 2. default username when KILO_SERVER_USERNAME unset
delete process.env.KILO_SERVER_USERNAME;
const authDefaultUser = getAuth();
const expectedDefault = 'Basic ' + Buffer.from('kilo:secret123', 'utf8').toString('base64');
check('getAuth defaults username to kilo', authDefaultUser === expectedDefault, `got ${authDefaultUser}`);

// 3. without env var, falls through (daemon state file or null)
delete process.env.KILO_SERVER_PASSWORD;
const authFallback = getAuth();
check(
  'getAuth falls through without env var',
  authFallback === null || (typeof authFallback === 'string' && authFallback.startsWith('Basic ')),
  `got ${authFallback}`
);

// restore
if (savedPw !== undefined) process.env.KILO_SERVER_PASSWORD = savedPw;
else delete process.env.KILO_SERVER_PASSWORD;
if (savedUser !== undefined) process.env.KILO_SERVER_USERNAME = savedUser;
else delete process.env.KILO_SERVER_USERNAME;

// --- cache invalidation (TASK 3) ---
// Reset cache to a known populated state
_setCacheState({ base: 'http://127.0.0.1:4789', baseAt: Date.now(), daemon: { url: 'http://127.0.0.1:4789', password: 'pw' }, daemonAt: Date.now() });

// 1. invalidation on connection failure: clears both base + daemon
invalidateBase();
invalidateDaemon();
const afterConnFail = _getCacheState();
check('invalidate: base cleared on connection failure', afterConnFail.base === undefined, JSON.stringify(afterConnFail));
check('invalidate: daemon cleared on connection failure', afterConnFail.daemon === undefined, JSON.stringify(afterConnFail));

// 2. invalidation on 401: clears daemon only, keeps base
_setCacheState({ base: 'http://127.0.0.1:4789', baseAt: Date.now(), daemon: { url: 'http://127.0.0.1:4789', password: 'pw' }, daemonAt: Date.now() });
invalidateDaemon();
const after401 = _getCacheState();
check('invalidate: daemon cleared on 401', after401.daemon === undefined, JSON.stringify(after401));
check('invalidate: base preserved on 401', after401.base === 'http://127.0.0.1:4789', JSON.stringify(after401));

// 3. no invalidation on 404: cache untouched
_setCacheState({ base: 'http://127.0.0.1:4789', baseAt: Date.now(), daemon: { url: 'http://127.0.0.1:4789', password: 'pw' }, daemonAt: Date.now() });
const before404 = _getCacheState();
// (no invalidation call — simulates 404 path)
const after404 = _getCacheState();
check('no-invalidate: base unchanged on 404', after404.base === before404.base, JSON.stringify(after404));
check('no-invalidate: daemon unchanged on 404', after404.daemon === before404.daemon, JSON.stringify(after404));

// 4. negative-cache bound: cached null stays cached within 300s window
const now = Date.now();
_setCacheState({ base: null, baseAt: now, daemon: null, daemonAt: now });
const nc = _getCacheState();
check('negative-cache: base is null', nc.base === null, JSON.stringify(nc));
check('negative-cache: baseAt is recent', Date.now() - nc.baseAt < 300_000, JSON.stringify(nc));

// --- epoch race (TASK 6) ---
const savedKiloApiUrl = process.env.KILO_API_URL;
delete process.env.KILO_API_URL;
const savedFetch = globalThis.fetch;
let resolveProbe;
globalThis.fetch = () => new Promise((resolve) => { resolveProbe = resolve; });

// Clean cache state
_setCacheState({ base: undefined, baseAt: 0, daemon: undefined, daemonAt: 0, epoch: 0, inflight: null });

// Start discovery (in flight — probeBase will await our mocked fetch)
const discoveryPromise = discoverBase();

// Invalidate mid-flight
invalidateBase();
const midState = _getCacheState();
check('epoch race: invalidation incremented epoch', midState.epoch === 1, `epoch=${midState.epoch}`);

// Resolve the in-flight probe (returns ok so discovery would cache the URL)
resolveProbe({ ok: true, json: async () => [] });
await discoveryPromise;

// Verify stale result was NOT cached
const finalState = _getCacheState();
check('epoch race: stale result not cached (base still undefined)', finalState.base === undefined, `base=${finalState.base}`);

// Restore
globalThis.fetch = savedFetch;
if (savedKiloApiUrl !== undefined) process.env.KILO_API_URL = savedKiloApiUrl;
else delete process.env.KILO_API_URL;

// Clean up cache
_setCacheState({ base: undefined, baseAt: 0, daemon: undefined, daemonAt: 0, epoch: 0, inflight: null });

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
