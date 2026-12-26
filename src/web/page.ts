// Control room HTML. Server-rendered, no JavaScript needed, no external
// assets. Visual rules: one solid background, one accent colour, plain
// sentence-case text, state carried by words rather than coloured badges.

import type { AppConfig } from '../config.ts';
import { DECISION_TABLE } from '../diagnose.ts';
import type { DataSource, MorningRun, RepairRecord } from '../domain.ts';
import { STATE_LABELS } from '../domain.ts';
import { BREAK_MODES, type BreakMode } from '../sim/world.ts';
import { localDayKey } from '../time.ts';

export const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const OUTCOME_LABEL: Readonly<Record<MorningRun['outcome'], string>> = {
  in_progress: 'In progress',
  healthy: 'Healthy, no action',
  repaired: 'Repaired and verified',
  rolled_back: 'Repair failed verification, rolled back, escalated',
  escalated: 'Escalated to the human',
  inconclusive: 'Inconclusive, no action',
  error: 'Farol error',
};

export interface LaneData {
  readonly source: DataSource;
  readonly title: string;
  readonly description: string;
  readonly runs: readonly MorningRun[];
  readonly events?: readonly { readonly at: string; readonly kind: string; readonly detail: string }[];
}

export interface PageData {
  readonly config: AppConfig;
  readonly now: Date;
  readonly lanes: readonly LaneData[];
  readonly breakForm: { readonly enabled: boolean; readonly cooldownLeftSec: number; readonly message: string | null } | null;
  readonly inProgress: boolean;
  /** The public read-only view: a notice instead of the break-it-now form. */
  readonly readOnly?: boolean;
  readonly fence: readonly string[];
  readonly pending: readonly string[];
}

const fmtTime = (iso: string | null, tz: string): string => {
  if (!iso) return 'not yet';
  return new Date(iso).toLocaleString('en-GB', { timeZone: tz, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

const fmtClock = (iso: string, tz: string): string => new Date(iso).toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' });

const hhmm = (t: { readonly hour: number; readonly minute: number }): string => `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;

function deadlineText(run: MorningRun, tz: string): string {
  if (run.deadline === null) return 'No deadline (demo or manual run)';
  const guards = run.guardedSlot ? `Guards the ${fmtClock(run.guardedSlot, tz)} collection, deadline` : 'Deadline';
  if (run.deadlineMet === null) return `${guards} ${fmtTime(run.deadline, tz)}, pending`;
  return `${guards} ${fmtTime(run.deadline, tz)}, ${run.deadlineMet ? 'met' : 'missed'}`;
}

function costText(run: MorningRun): string {
  if (run.outcome === 'in_progress') return 'Running';
  const c = run.cost;
  const llm = c.llmCalls > 0 ? `, ${c.llmCalls} model calls, ${c.promptTokens + c.completionTokens} tokens` : ', no model calls';
  const conn = c.connectorRequests ? `, ${c.connectorRequests} memory/archive requests` : '';
  return `${c.httpRequests} HTTP requests${llm}${conn}, ${(c.durationMs / 1000).toFixed(1)} s`;
}

function evidenceTable(ev: Readonly<Record<string, unknown>>): string {
  const rows = Object.entries(ev)
    .map(([k, v]) => `<tr><th>${esc(k)}</th><td><code>${esc(v === null ? 'null' : v)}</code></td></tr>`)
    .join('');
  return rows ? `<table class="ev">${rows}</table>` : '';
}

function repairSection(r: RepairRecord, tz: string): string {
  const steps = r.steps
    .map((s) => `<li><span class="step">${esc(s.step)}</span> ${esc(s.status)} at ${esc(fmtTime(s.at, tz))}: ${esc(s.detail)}${evidenceTable(s.evidence)}</li>`)
    .join('');
  const ver = r.verifications
    .map(
      (v) =>
        `<h5>Verification, ${esc(v.phase.replace('_', ' '))}: ${v.passed ? 'passed' : 'failed'}</h5><ul>${v.checks
          .map((c) => `<li>${c.passed ? 'Pass' : 'Fail'}: ${esc(c.summary)}${evidenceTable(c.evidence)}</li>`)
          .join('')}</ul>`,
    )
    .join('');
  const cps = r.checkpoints.map((c) => `${esc(c.kind)} <code>${esc(c.id)}</code>`).join(', ') || 'none';
  return `<h4>Repair</h4>
<p>Scorer: ${esc(r.scorerKind)}. Checkpoints: ${cps}. Staged ${r.staged}, written ${r.written.length}, already scored ${r.alreadyScored.length}, failed ${r.failedItems.length}. Rolled back: ${r.rolledBack ? 'yes' : 'no'}.</p>
${r.compensation.length ? `<p class="warn">Written before the failed verification (the API cannot unscore them; human review): <code>${esc(r.compensation.join(', '))}</code></p>` : ''}
<ol class="steps">${steps}</ol>${ver}`;
}

function runDetails(run: MorningRun, tz: string): string {
  const dx = run.diagnosis;
  const checks = dx
    ? `<table class="checks"><thead><tr><th>Check</th><th>Result</th><th>Evidence</th><th>Thresholds</th></tr></thead><tbody>${dx.checks
        .map((c) => `<tr><td><code>${esc(c.id)}</code></td><td>${esc(c.outcome)}<br><span class="muted">${esc(c.summary)}</span></td><td>${evidenceTable(c.evidence)}</td><td>${evidenceTable(c.thresholds)}</td></tr>`)
        .join('')}</tbody></table>
<p>Decision: row <strong>${esc(dx.ruleId)}</strong>, ${esc(dx.rule)}</p>`
    : '<p>Observing: reading the pipeline. The queue trend needs two samples a minute apart, so the diagnosis lands about a minute in.</p>';
  const obs = run.observation;
  const obsLine = obs
    ? `<p class="muted">Read ${obs.source === 'SAMPLE' ? 'the SAMPLE simulator' : esc(obs.baseUrl)}; first response ${esc(obs.api.firstResponseMs ?? 'none')} ms${obs.api.coldStart ? ' (cold start)' : ''}; queue read by ${esc(obs.pending?.method ?? 'none')}${obs.api.adminError ? `; admin access failed: ${esc(obs.api.adminError)}` : ''}.</p>`
    : '';
  const esc8 = run.escalation
    ? `<h4>Escalation</h4><p>${esc(run.escalation.reason)}</p><ul>${run.escalation.actions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>`
    : '';
  return `${obsLine}${checks}${run.repair ? repairSection(run.repair, tz) : ''}${esc8}${run.error ? `<p class="warn">Error: ${esc(run.error)}</p>` : ''}
${connectorsSection(run)}${memorySection(run, tz)}${briefSection(run)}${audioSection(run)}${gradeSection(run, tz)}${archiveSection(run)}
<p class="muted">Decision log: <a href="/api/runs/${esc(run.id)}/log">/api/runs/${esc(run.id)}/log</a>, run record: <a href="/api/runs/${esc(run.id)}">/api/runs/${esc(run.id)}</a>.</p>`;
}

const BACKEND_LABEL: Readonly<Record<string, string>> = {
  pinecone: 'Pinecone',
  box: 'Box',
  'local-standin': 'local stand-in',
};

/** Which path each connector leg took on this run, said plainly: the real connector or the stand-in, and why. */
function connectorsSection(run: MorningRun): string {
  const legs = run.connectors ?? null;
  if (!legs) return run.recall || run.brief || run.archive ? '<p class="muted">Connector paths: not recorded (run from before build step 5).</p>' : '';
  const row = (l: (typeof legs)[number]): string => {
    const what = l.path === 'connector' ? `<strong>${esc(l.service)} connector</strong>` : l.path === 'standin' ? '<strong class="warn">local stand-in</strong>' : '<strong>off</strong>';
    return `<tr><td>${esc(l.leg)}</td><td>${what}</td><td>${esc(l.backend)}${l.reason ? `<br><span class="muted">${esc(l.reason)}</span>` : ''}${l.probeMs !== null ? `<br><span class="muted">probe ${esc(l.probeMs)} ms</span>` : ''}</td></tr>`;
  };
  return `<h4>Connector paths this run</h4><table><thead><tr><th>Leg</th><th>Path</th><th>Backend</th></tr></thead><tbody>${legs.map(row).join('')}</tbody></table>`;
}

function audioSection(run: MorningRun): string {
  const a = run.audio ?? null;
  if (!a) return '';
  return `<h4>Audio brief</h4><audio controls preload="none" src="/api/runs/${esc(run.id)}/audio"></audio>
<p class="muted">${esc(a.seconds)} s, ${esc(a.words)} words, ${esc(a.stories)} stories, read by Deepgram <code>${esc(a.model)}</code> through the Sprites gateway; archived as <code>${esc(a.file)}</code>.</p>
<details><summary>Script (built by code from the brief)</summary><p>${esc(a.script)}</p></details>`;
}

function memorySection(run: MorningRun, tz: string): string {
  const r = run.recall ?? null;
  if (!r) return '';
  const rows = r.matches
    .map((m) => `<li><code>${esc(m.runId)}</code> ${esc(fmtTime(m.at, tz))}: ${esc(m.summary)} <span class="muted">similarity ${esc(m.similarity)}${m.grade ? `, that call was graded ${esc(m.grade)}` : ''}</span></li>`)
    .join('');
  return `<h4>Memory</h4>
<p>${r.matches.length ? `${plural(r.matches.length, 'similar past incident')}` : 'First incident of its kind in memory'}; ${r.recurrences} of the same state in the last ${esc(r.thresholds['window_days'])} days. ${r.recurring ? '<strong>Recurring</strong>: escalated even if the repair verifies.' : 'Not recurring.'} <span class="muted">${esc(BACKEND_LABEL[r.backend] ?? r.backend)}, namespace <code>${esc(r.namespace)}</code>, minimum similarity ${esc(r.thresholds['min_similarity'])}.</span></p>
${rows ? `<ul>${rows}</ul>` : ''}`;
}

function briefSection(run: MorningRun): string {
  const b = run.brief ?? null;
  if (!b) return '';
  const stories = b.stories
    .map((s) => `<li><a href="${esc(/^https?:\/\//.test(s.url) ? s.url : '#')}" rel="noreferrer noopener">${esc(s.title)}</a> <span class="muted">score ${esc(s.score)}, ${esc(s.source || 'unknown source')}</span>${s.summary ? `<br><span class="muted">${esc(s.summary)}</span>` : ''}</li>`)
    .join('');
  const skipped = b.skipped
    .map((s) => `<li>${esc(s.title)}: same story as ${esc(s.duplicateOf.title)} <span class="muted">(${s.duplicateOf.where === 'memory' ? 'briefed before' : 'in this brief'}, similarity ${esc(s.duplicateOf.similarity)})</span></li>`)
    .join('');
  return `<h4>Brief${b.confident ? '' : ': none confident'}</h4><p>${esc(b.reason)} <span class="muted">Never posted anywhere. Dedupe memory: ${esc(BACKEND_LABEL[b.memoryBackend] ?? b.memoryBackend)}.</span></p>
${stories ? `<ol>${stories}</ol>` : ''}${skipped ? `<details><summary>${plural(b.skipped.length, 'duplicate')} skipped</summary><ul>${skipped}</ul></details>` : ''}`;
}

function gradeSection(run: MorningRun, tz: string): string {
  const g = run.selfGrade && typeof run.selfGrade === 'object' ? run.selfGrade : null;
  if (!g) return '';
  return `<h4>Self-grade of an earlier call</h4>
<p>This run re-read the pipeline and graded <code>${esc(g.gradedRunId)}</code> (${esc(fmtTime(g.gradedRunAt, tz))}): the call <code>${esc(g.call.state)}</code> was <strong>${esc(g.call.grade)}</strong>. ${esc(g.call.why)}</p>${evidenceTable(g.call.evidence)}
${g.pick ? `<p>Best-story pick: <strong>${esc(g.pick.grade)}</strong>. ${esc(g.pick.why)}</p>` : ''}`;
}

function archiveSection(run: MorningRun): string {
  const a = run.archive ?? null;
  const errs = run.followupErrors ?? [];
  const err = errs.length ? `<p class="warn">Follow-up errors (the diagnosis and repair are unaffected): ${esc(errs.join('; '))}</p>` : '';
  if (!a) return err;
  return `<p class="muted">Archived to ${esc(BACKEND_LABEL[a.backend] ?? a.backend)}: <code>${esc(a.path)}</code>, ${a.files.map((f) => `${esc(f.name)} (${f.bytes} B)`).join(', ')}.</p>${err}`;
}

/** What a lane's self-grades say, for the lane header. */
function gradeTally(runs: readonly MorningRun[]): string {
  const gs = runs.map((r) => (r.selfGrade && typeof r.selfGrade === 'object' ? r.selfGrade : null)).filter((g) => g !== null);
  if (gs.length === 0) return 'No call graded yet: a call is graded the next day, from facts read then.';
  const n = (v: string): number => gs.filter((g) => g.call.grade === v).length;
  const picks = gs.filter((g) => g.pick);
  return `Self-grades: ${n('correct')} correct, ${n('wrong')} wrong, ${n('unverifiable')} unverifiable${picks.length ? `; best-story picks ${picks.filter((g) => g.pick?.grade === 'held').length} held of ${picks.length}` : ''}.`;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

function lane(l: LaneData, cfg: AppConfig, now: Date, open: string | null): string {
  const tz = cfg.thresholds.timezone;
  const days: string[] = [];
  for (let i = 0; i < 7; i++) days.push(localDayKey(new Date(now.getTime() - i * 86_400_000), tz));
  const byDay = new Map<string, MorningRun[]>();
  for (const r of l.runs) {
    const list = byDay.get(r.morning) ?? [];
    list.push(r);
    byDay.set(r.morning, list);
  }
  const counters = {
    runs: l.runs.length,
    attempted: l.runs.filter((r) => r.repair?.attempted).length,
    verified: l.runs.filter((r) => r.outcome === 'repaired').length,
    rolledBack: l.runs.filter((r) => r.repair?.rolledBack).length,
  };
  const gradedBy = new Map<string, { by: string; grade: string }>();
  for (const r of l.runs) {
    const g = r.selfGrade && typeof r.selfGrade === 'object' ? r.selfGrade : null;
    if (g) gradedBy.set(g.gradedRunId, { by: r.id, grade: g.call.grade });
  }
  const gradeNote = (id: string): string => {
    const g = gradedBy.get(id);
    return g ? ` <span class="muted">Graded the next day: ${esc(g.grade)} (by <code>${esc(g.by)}</code>).</span>` : '';
  };
  const mornings = days
    .map((day) => {
      const runs = byDay.get(day) ?? [];
      if (runs.length === 0) return `<li class="morning empty"><span class="day">${esc(day)}</span> <span class="muted">no run</span></li>`;
      return `<li class="morning"><h3>${esc(day)}</h3><ul class="runs">${runs
        .map(
          (r) => `<li class="run"><details${open === r.id || r.outcome === 'in_progress' ? ' open' : ''}><summary><span class="time">${esc(fmtTime(r.startedAt, tz))}</span> <span class="state">${esc(r.diagnosis ? STATE_LABELS[r.diagnosis.state] : 'Observing')}</span>${r.diagnosis ? ` <code>${esc(r.diagnosis.state)}</code> ${esc(r.diagnosis.ruleId)}` : ''}. ${esc(OUTCOME_LABEL[r.outcome])}. <span class="muted">${esc(deadlineText(r, tz))}. ${esc(costText(r))}. Trigger: ${esc(r.trigger)}.</span>${gradeNote(r.id)}${r.note ? `<br><span class="muted">${esc(r.note)}</span>` : ''}</summary>${runDetails(r, tz)}</details></li>`,
        )
        .join('')}</ul></li>`;
    })
    .join('');
  return `<section class="lane" id="${esc(l.source.toLowerCase())}">
<h2><span class="src">${esc(l.source)}</span> ${esc(l.title)}</h2>
<p>${esc(l.description)}</p>
<p class="counters">Last 7 days: ${plural(counters.runs, 'run')}, ${plural(counters.attempted, 'repair')} attempted, ${counters.verified} verified, ${counters.rolledBack} rolled back. ${esc(gradeTally(l.runs))}</p>
${l.events && l.events.length ? `<details class="events"><summary>Simulator events</summary><ul>${l.events.map((e) => `<li><span class="muted">${esc(fmtTime(e.at, tz))}</span> ${esc(e.kind)}: ${esc(e.detail)}</li>`).join('')}</ul></details>` : ''}
<ol class="timeline">${mornings}</ol>
</section>`;
}

function breakSection(b: NonNullable<PageData['breakForm']>): string {
  const options = (Object.keys(BREAK_MODES) as BreakMode[])
    .map((m, i) => `<label><input type="radio" name="mode" value="${esc(m)}"${i === 0 ? ' checked' : ''}> ${esc(BREAK_MODES[m])}</label>`)
    .join('');
  const disabled = !b.enabled || b.cooldownLeftSec > 0;
  return `<section class="break" id="break">
<h2>Break it now</h2>
<p>Stalls the SAMPLE pipeline on demand, then wakes Farol on it. Only the simulator can be broken from here; the live pipeline is never touched by this button. A run takes under two minutes (78 s measured from the click to a verified repair), most of it the minute between the two queue samples.</p>
<form method="post" action="/break">${options}
<button type="submit"${disabled ? ' disabled' : ''}>Break the sample pipeline</button>
${b.cooldownLeftSec > 0 ? `<span class="muted">Available again in ${b.cooldownLeftSec} s.</span>` : ''}
${!b.enabled ? '<span class="muted">Disabled: the kill switch is engaged.</span>' : ''}
</form>
${b.message ? `<p class="note">${esc(b.message)}</p>` : ''}
</section>`;
}

function nowSection(d: PageData): string {
  const tz = d.config.thresholds.timezone;
  const rows = d.lanes
    .map((l) => {
      const r = l.runs[0];
      if (!r) return `<li><span class="src">${esc(l.source)}</span> No run yet.</li>`;
      const state = r.diagnosis ? `${STATE_LABELS[r.diagnosis.state]} (<code>${esc(r.diagnosis.state)}</code>, row ${esc(r.diagnosis.ruleId)})` : 'Observing';
      return `<li><span class="src">${esc(l.source)}</span> ${state}. ${esc(OUTCOME_LABEL[r.outcome])}. <span class="muted">Last run ${esc(fmtTime(r.startedAt, tz))}, ${esc(costText(r))}.</span></li>`;
    })
    .join('');
  return `<section id="now"><h2>Right now</h2><ul class="now">${rows}</ul></section>`;
}

function decisionTable(cfg: AppConfig): string {
  const th = cfg.thresholds;
  const slots = th.collectionSlots.map((s) => `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`).join(' and ');
  return `<section id="table"><h2>The decision table</h2>
<p>Code diagnoses, not a model. Four typed checks, fixed thresholds, first matching row wins. The model only scores items, with the pipeline's own prompt.</p>
<ul>
<li><code>collection_freshness</code>: newest fetch at or after the latest due slot (${esc(slots)} ${esc(th.timezone)}, due ${th.collectionGraceMin} min after the slot), tolerance ${th.collectionToleranceMin} min.</li>
<li><code>unscored_age</code>: oldest unscored item at most ${th.maxUnscoredAgeMin} min old.</li>
<li><code>queue_trend</code>: two queue samples ${cfg.observe.trendWindowSec} s apart; passes if empty or shrinking.</li>
<li><code>scorer_heartbeat</code>: with items waiting, a score within ${th.heartbeatMaxLagMin} min or after the oldest waiting item arrived.</li>
</ul>
<table class="rules"><thead><tr><th>Row</th><th>When</th><th>State</th><th>Why</th></tr></thead><tbody>${DECISION_TABLE.map(
    (r) => `<tr><td>${esc(r.id)}</td><td>${esc(r.when)}</td><td><code>${esc(r.state)}</code></td><td>${esc(r.why)}</td></tr>`,
  ).join('')}</tbody></table></section>`;
}

const CSS = `
:root{--bg:#f4f2ec;--fg:#1f2328;--muted:#5d636b;--line:#d6d2c8;--accent:#9a3412}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1060px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:28px;margin:0 0 4px}
h2{font-size:20px;margin:36px 0 8px;border-bottom:1px solid var(--line);padding-bottom:6px}
h3{font-size:15px;margin:16px 0 4px}
h4{font-size:14px;margin:14px 0 4px}h5{font-size:13px;margin:10px 0 2px}
a{color:var(--accent)}
code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
.muted{color:var(--muted)}
.src{color:var(--accent);font-weight:700;margin-right:6px}
.timeline,.runs{list-style:none;padding:0;margin:0}
.morning{border-left:2px solid var(--line);padding-left:14px;margin-left:4px}
.run summary{cursor:pointer;padding:6px 0}
.state{font-weight:600}
table{border-collapse:collapse;margin:6px 0;width:100%}
th,td{border:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top;font-size:13px}
table.ev{width:auto;margin:2px 0}table.ev th,table.ev td{border:none;padding:0 8px 0 0;font-weight:400}
table.ev th{color:var(--muted)}
.warn{color:var(--accent);font-weight:600}
.break form label{display:block;margin:4px 0}
button{background:var(--accent);color:#fff;border:0;padding:8px 14px;font:inherit;cursor:pointer;margin-top:8px}
button[disabled]{opacity:.45;cursor:not-allowed}
.note{border-left:3px solid var(--accent);padding-left:10px}
.step{font-family:ui-monospace,monospace;font-size:12.5px}
.now{list-style:none;padding:0}.now li{margin:4px 0}
.morning.empty{padding:2px 0 2px 14px;font-size:13px}.day{font-weight:600}
`;

export function renderPage(d: PageData, open: string | null): string {
  const tz = d.config.thresholds.timezone;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${d.inProgress ? '<meta http-equiv="refresh" content="4">' : ''}
<title>Farol control room</title><style>${CSS}</style></head><body><main>
<h1>Farol</h1>
<p>The lighthouse keeper of a daily AI-news video pipeline. After each collection (${esc(d.config.thresholds.collectionSlots.map(hhmm).join(' and '))}, ${esc(tz)}) a native Sprite automation wakes it; it reads the pipeline, diagnoses it with a decision table in code, repairs only a stalled scoring queue behind a checkpoint, verifies the repair or rolls it back, and escalates everything else. It never publishes anything.</p>
<p class="muted">Page rendered ${esc(fmtTime(d.now.toISOString(), tz))}. LIVE and SAMPLE data are kept in separate lanes and never mixed.${d.inProgress ? ' A run is in progress; this page refreshes every 4 s.' : ''}</p>
${nowSection(d)}
${d.readOnly ? '<section id="view"><p class="note">This is the public read-only view of the control room. It has no action routes: break-it-now and every other control live only in the private room behind Sprite sign-in. Everything below is the same data the private room shows.</p></section>' : ''}
${d.breakForm ? breakSection(d.breakForm) : ''}
${d.lanes.map((l) => lane(l, d.config, d.now, open)).join('')}
<section id="fence"><h2>The fence</h2><ul>${d.fence.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></section>
${decisionTable(d.config)}
<section id="pending"><h2>Not built yet, or waiting on a connection</h2><ul>${d.pending.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></section>
</main></body></html>`;
}
