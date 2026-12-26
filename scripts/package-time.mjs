// node [--max-optimized-bytecode-size=10000000] time.mjs <root> <what>…: c | js | <wasm>; the best of 5 alternating rounds a function, ms, answers compared
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { loadavg } from 'node:os'
const [root, only, ...what] = process.argv.slice(2)
const lanes = []
for (const w of what) {
  if (w === 'c' || w.endsWith('.cjs')) {
    const m = createRequire(import.meta.url)(w === 'c' ? './sumo.cjs' : './' + w); await m.ready; while (!m.HEAPU8) await new Promise(r => setTimeout(r, 5))
    const S = m._crypto_hash_sha256 ? m : m.libsodium, A = S._malloc
    const IN = A(131072), OUT = A(131200), K = A(64), SEED = A(64), PK = A(4096), SK = A(4096), SIG = A(8192), LEN = A(16), CT = A(4096), SS = A(64), M = () => S.HEAPU8
    for (let i = 0; i < 131072; i++) M()[IN + i] = (i * 31 + (i >> 8)) & 255
    for (let i = 0; i < 64; i++) { M()[K + i] = i * 5 + 1; M()[SEED + i] = i * 11 + 3 }
    const sum = (p, n) => { let h = -2128831035; for (let i = 0; i < n; i++) h = Math.imul(h ^ M()[p + i], 16777619); return h | 0 }
    const rep = (r, f) => { for (let i = 0; i < r; i++) f() }
    const sha3 = S._crypto_hash_sha3256
    lanes.push(['C', {
      sha256: (n, r) => (rep(r, () => S._crypto_hash_sha256(OUT, IN, BigInt(n))), sum(OUT, 32)),
      sha3: (n, r) => (rep(r, () => sha3(OUT, IN, BigInt(n))), sum(OUT, 32)),
      blake2b: (n, r) => (rep(r, () => S._crypto_generichash(OUT, 32, IN, BigInt(n), 0, 0)), sum(OUT, 32)),
      chacha: (n, r) => (rep(r, () => S._crypto_aead_chacha20poly1305_ietf_encrypt(OUT, LEN, IN, BigInt(n), 0, 0n, 0, SEED, K)), sum(OUT, n + 16)),
      aegis: (n, r) => (rep(r, () => S._crypto_aead_aegis128l_encrypt(OUT, LEN, IN, BigInt(n), 0, 0n, 0, SEED, K)), sum(OUT, n + 32)),
      x25519: r => (rep(r, () => S._crypto_scalarmult_base(PK, K)), sum(PK, 32)),
      ed25519: r => { let ok = 0; S._crypto_sign_seed_keypair(PK, SK, SEED); rep(r, () => { S._crypto_sign_detached(SIG, 0, IN, 64n, SK); ok += S._crypto_sign_verify_detached(SIG, IN, 64n, PK) === 0 ? 1 : 0 }); return sum(SIG, 64) + ok },
      mlkem: r => { let ok = 0; S._crypto_kem_mlkem768_seed_keypair(PK, SK, SEED); rep(r, () => { S._crypto_kem_mlkem768_enc_deterministic(CT, SS, PK, K); S._crypto_kem_mlkem768_dec(OUT, CT, SK); ok += sum(OUT, 32) === sum(SS, 32) ? 1 : 0 }); return sum(CT, 1088) + ok },
      argon2id: r => { let e = 0; rep(r, () => { e |= S._crypto_pwhash(OUT, 32n, IN, 16n, SEED, 2n, 1048576, 2) }); return e * 1e10 + sum(OUT, 32) },
      scrypt: r => { let e = 0; rep(r, () => { e |= S._crypto_pwhash_scryptsalsa208sha256_ll(IN, 16, SEED, 16, 1024n, 8, 1, OUT, 32) }); return e * 1e10 + sum(OUT, 32) },
    }])
  } else if (w === 'js' || w.endsWith('.js')) lanes.push(['node ' + w, await import(w === 'js' ? './sodium.js' : './' + w)])
  else if (w.startsWith('raw:') || w.startsWith('pair:')) {
    const big = w.startsWith('raw:'), f = w.slice(w.indexOf(':') + 1)
    const mod = new WebAssembly.Module(readFileSync(f)), im = {}
    for (const i of WebAssembly.Module.imports(mod)) (im[i.module] ??= {})[i.name] = i.kind === 'function' ? () => 0 : i.kind === 'global' ? new WebAssembly.Global({ value: 'i32', mutable: true }, 0) : undefined
    const E = new WebAssembly.Instance(mod, im).exports; E.f()
    const A = E.w, IN = A(131072), OUT = A(131200), K = A(64), SEED = A(64), PK = A(4096), SK = A(4096), SIG = A(8192), LEN = A(16), CT = A(4096), SS = A(64), M = () => new Uint8Array(E.e.buffer)
    const m = M(); for (let i = 0; i < 131072; i++) m[IN + i] = (i * 31 + (i >> 8)) & 255
    for (let i = 0; i < 64; i++) { m[K + i] = i * 5 + 1; m[SEED + i] = i * 11 + 3 }
    const sum = (p, n) => { const m = M(); let h = -2128831035; for (let i = 0; i < n; i++) h = Math.imul(h ^ m[p + i], 16777619); return h | 0 }
    const L = big ? (n) => [BigInt(n)] : (n) => [n, 0], rep = (r, f) => { for (let i = 0; i < r; i++) f() }
    lanes.push([w, {
      sha256: (n, r) => (rep(r, () => E.j(OUT, IN, ...L(n))), sum(OUT, 32)),
      sha3: (n, r) => (rep(r, () => E.k(OUT, IN, ...L(n))), sum(OUT, 32)),
      blake2b: (n, r) => (rep(r, () => E.i(OUT, 32, IN, ...L(n), 0, 0)), sum(OUT, 32)),
      chacha: (n, r) => (rep(r, () => E.h(OUT, LEN, IN, ...L(n), 0, ...L(0), 0, SEED, K)), sum(OUT, n + 16)),
      aegis: (n, r) => (rep(r, () => E.g(OUT, LEN, IN, ...L(n), 0, ...L(0), 0, SEED, K)), sum(OUT, n + 32)),
      x25519: r => (rep(r, () => E.q(PK, K)), sum(PK, 32)),
      ed25519: r => { let ok = 0; E.s(PK, SK, SEED); rep(r, () => { E.t(SIG, 0, IN, ...L(64), SK); ok += E.u(SIG, IN, ...L(64), PK) === 0 ? 1 : 0 }); return sum(SIG, 64) + ok },
      mlkem: r => { let ok = 0; E.l(PK, SK, SEED); rep(r, () => { E.m(CT, SS, PK, K); E.n(OUT, CT, SK); ok += sum(OUT, 32) === sum(SS, 32) ? 1 : 0 }); return sum(CT, 1088) + ok },
      argon2id: r => { let e = 0; rep(r, () => { e |= E.o(OUT, ...L(32), IN, ...L(16), SEED, ...L(2), 1048576, 2) }); return e * 1e10 + sum(OUT, 32) },
      scrypt: r => { let e = 0; rep(r, () => { e |= E.p(IN, 16, SEED, 16, ...L(1024), 8, 1, OUT, 32) }); return e * 1e10 + sum(OUT, 32) },
    }])
  } else lanes.push([w.replace('.wasm', ''), (await (await import(root + '/interop.js')).instantiate(readFileSync(w))).exports])
}
const CASES = [['sha256', 65536, 2], ['sha3', 65536, 2], ['blake2b', 65536, 2], ['chacha', 65536, 2], ['aegis', 65536, 2], ['x25519', 2], ['ed25519', 2], ['mlkem', 2], ['argon2id', 1], ['scrypt', 2]]
console.log('load', loadavg()[0].toFixed(1), '|', lanes.map(l => l[0]).join('  '))
const logs = lanes.map(() => 0); let k = 0
for (const [n, ...a] of CASES) {
  if (only !== 'all' && !only.split(',').includes(n)) continue
  const best = lanes.map(() => Infinity), val = []
  for (let round = 0; round < 5; round++) lanes.forEach(([, l], i) => { const end = performance.now() + 250; let c = 0; while (performance.now() < end || c < 2) { const t = performance.now(); val[i] = l[n](...a); best[i] = Math.min(best[i], performance.now() - t); c++ } })
  k++; best.forEach((b, i) => logs[i] += Math.log(b / best[0]))
  console.log(n.padEnd(9), val.every(v => Object.is(v, val[0])) ? 'ok  ' : 'DIFF ' + val.join(), best.map((b, i) => b.toFixed(3) + (i ? ` (${(b / best[0]).toFixed(1)}x)` : '')).join('  '))
}
console.log('geomean over the first:', logs.map(l => Math.exp(l / k).toFixed(2)).join('  '))
