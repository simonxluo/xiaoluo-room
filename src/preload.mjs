// Load in the DSH host only. Do not pass this flag through NODE_OPTIONS to children.
import { readFile } from 'node:fs/promises';
if (process.env.XIAOLUO_CONFIG && !process.env.XIAOLUO_LISTENER) {
  process.env.XIAOLUO_LISTENER = '1';
  const path = process.env.XIAOLUO_CONFIG;
  delete process.env.XIAOLUO_CONFIG;
  setImmediate(async () => {
    try {
      const { listen } = await import('./mac.mjs');
      await listen(JSON.parse(await readFile(path,'utf8')));
    } catch { console.warn('[room] could not start Mac listener'); }
  });
}
