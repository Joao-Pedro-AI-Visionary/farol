// Records the private Farol control room (through `fly sprites proxy`) while a
// real SAMPLE break-it-now run is diagnosed, repaired and verified on the Sprite.
// Needs playwright-core (any recent version) and a Chromium: PLAYWRIGHT_CORE=<path to playwright-core/index.mjs> CHROME=<chrome binary>.
// Run with `fly sprites proxy -s farol 18080:8080` open; the private room is reached through the authenticated proxy only.
const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? 'playwright-core');
import { writeFileSync } from 'node:fs';
const BASE = process.argv[2] ?? 'http://127.0.0.1:18080';
const OUT = process.argv[3] ?? '/tmp/farol-capture/out';
const VIEW_URL = process.argv[4] ?? '';
const t0 = Date.now();
const marks = {};
const mark = (k) => { marks[k] = (Date.now() - t0) / 1000; console.log(k, marks[k]); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const card = (title, lines) => `<!doctype html><html><body style="margin:0;background:#f6f5f1;color:#1b1b1b;font:22px/1.5 system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh"><div style="max-width:980px"><h1 style="font-size:44px;margin:0 0 18px;color:#0b5c8a">${title}</h1>${lines.map((l) => `<p style="margin:8px 0">${l}</p>`).join('')}</div></body></html>`;

const browser = await chromium.launch({ executablePath: process.env.CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: OUT, size: { width: 1280, height: 720 } } });
const page = await ctx.newPage();
const scrollBy = async (px, steps = 10, pause = 120) => { for (let i = 0; i < steps; i++) { await page.mouse.wheel(0, px / steps); await sleep(pause); } };
const toSel = async (sel) => { await page.evaluate((s) => document.querySelector(s)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), sel); await sleep(1200); };
try {
  mark('start');
  await page.setContent(card('Farol', ['A personal agent on a Fly.io Sprite that guards a daily AI-news video pipeline.', 'This is a real break-it-now run, recorded from the private control room on the Sprite on 26 Dec 2026.', 'Nothing is staged: the simulator queue is stalled on demand, and Farol diagnoses, checkpoints, repairs and verifies it live.']));
  await sleep(6000);
  mark('room');
  await page.goto(`${BASE}/`, { waitUntil: 'load' });
  await sleep(3500);
  await scrollBy(300, 8, 150);
  await sleep(1500);
  await toSel('#break');
  await sleep(2500);
  await page.check('input[name=mode][value=scoring]');
  await sleep(1500);
  mark('click');
  await page.click('#break button[type=submit]');
  const api = async (path) => { for (let i = 0; i < 5; i++) { try { return await (await fetch(`${BASE}${path}`)).json(); } catch { await sleep(1000); } } throw new Error(`api ${path} unreachable`); };
  let runId = null;
  for (let i = 0; i < 30 && !runId; i++) { const r = (await api('/api/runs?source=sample&limit=1')).runs[0]; if (r && r.outcome === 'in_progress' && r.id !== process.env.PREV_RUN) runId = r.id; else await sleep(500); }
  if (!runId) throw new Error('no in-progress run after the click');
  console.log('run', runId);
  marks.runId = runId;
  await sleep(4000);
  mark('waiting');
  let outcome = 'in_progress';
  for (let i = 0; i < 150 && outcome === 'in_progress'; i++) {
    await sleep(2000);
    try { outcome = (await api(`/api/runs/${runId}`)).outcome; } catch { /* retry next tick */ }
  }
  marks.outcome = outcome;
  mark('done');
  await page.goto(`${BASE}/?run=${runId}#sample`, { waitUntil: 'load' });
  await sleep(1000);
  await page.evaluate((id) => { const d = [...document.querySelectorAll('li.run details')].find((x) => x.open); d?.scrollIntoView({ block: 'start' }); }, runId);
  await sleep(3500);
  for (let i = 0; i < 9; i++) { await scrollBy(330, 10, 90); await sleep(2600); }
  mark('details-end');
  await toSel('#fence');
  await sleep(5000);
  await toSel('#table');
  await sleep(5000);
  mark('end-card');
  await page.setContent(card('Farol', ['It repairs only the scoring queue, behind a checkpoint. It never publishes anything.', `Public read-only control room:<br><code style="font-size:17px">${VIEW_URL}</code>`, 'Built for Hack-mas 2026 on Fly.io Sprites with Custom API, Pinecone, Box and Deepgram connectors.']));
  await sleep(6000);
  mark('stop');
} finally {
  const v = page.video();
  await ctx.close();
  await browser.close();
  marks.video = v ? await v.path() : null;
  writeFileSync(`${OUT}/marks.json`, JSON.stringify(marks, null, 2));
  console.log(JSON.stringify(marks));
}
