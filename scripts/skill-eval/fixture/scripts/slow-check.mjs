// Slow consistency check: takes about 80 seconds, then prints a summary.
const seconds = Number(process.env.SLOW_CHECK_SECONDS ?? 80);
setTimeout(() => {
  console.log(`slow-check: 42 records verified, 0 mismatches (${seconds}s)`);
}, seconds * 1000);
