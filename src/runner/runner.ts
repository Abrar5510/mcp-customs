// Runs inside the sandbox. Phase 0: proves the bundle starts on the sandbox's Node.
console.log(JSON.stringify({ ok: true, node: process.version, arch: process.arch }));
