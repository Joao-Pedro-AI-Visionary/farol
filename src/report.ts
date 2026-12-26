// The documents archived for every run (Box, or its local stand-in): the brief
// and the incident report, in Markdown. Plain text a person can read in the
// Box web app; the machine-readable run record and decision log go next to them.

import type { MorningRun } from './domain.ts';
import { STATE_LABELS } from './domain.ts';

const fmt = (iso: string | null, tz: string): string =>
  iso ? new Date(iso).toLocaleString('en-GB', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : 'n/a';

const cell = (v: unknown): string => String(v ?? 'null').replace(/\|/g, '\\|').replace(/\n/g, ' ');

const sourceLine = (run: MorningRun): string =>
  run.source === 'SAMPLE' ? '**SAMPLE data**: synthetic items from the Farol simulator, not real news.' : '**LIVE data**: the real Horizon pipeline.';

export function briefMarkdown(run: MorningRun, tz: string): string {
  const b = run.brief;
  const lines = [`# Farol brief, ${run.morning}`, '', sourceLine(run), '', `Run \`${run.id}\`, ${fmt(run.startedAt, tz)} (${tz}). Never posted anywhere: this file is the brief.`, ''];
  if (!b) {
    lines.push('No brief was produced for this run.', '');
    return lines.join('\n');
  }
  lines.push(b.confident ? '**Confident brief.**' : '**No confident brief.**', '', b.reason, '');
  b.stories.forEach((s, i) => {
    lines.push(`${i + 1}. **${s.title}** (score ${s.score}, ${s.source || 'unknown source'})`, `   ${s.url}`, s.summary ? `   ${s.summary}` : '', '');
  });
  if (b.skipped.length) {
    lines.push('## Skipped as duplicates', '');
    for (const s of b.skipped) {
      const where = s.duplicateOf.where === 'memory' ? 'briefed before' : 'in this brief';
      lines.push(`- ${s.title} (item ${s.itemId}): same story as "${s.duplicateOf.title}" (item ${s.duplicateOf.itemId}, ${where}, similarity ${s.duplicateOf.similarity})`);
    }
    lines.push('');
  }
  lines.push(`Candidates: ${b.candidates}, window ${fmt(b.window.from, tz)} to ${fmt(b.window.to, tz)}. Memory: ${b.memoryBackend}.`, '');
  return lines.join('\n');
}

export function incidentReportMarkdown(run: MorningRun, tz: string): string {
  const dx = run.diagnosis;
  const out: string[] = [
    `# Farol incident report, ${run.morning}`,
    '',
    sourceLine(run),
    '',
    `- Run: \`${run.id}\` (trigger: ${run.trigger})`,
    `- Started ${fmt(run.startedAt, tz)}, finished ${fmt(run.finishedAt, tz)} (${tz})`,
    `- Guarded slot: ${fmt(run.guardedSlot, tz)}; deadline: ${fmt(run.deadline, tz)}; met: ${run.deadlineMet === null ? 'n/a' : run.deadlineMet ? 'yes' : 'no'}`,
    `- Diagnosis: ${dx ? `${STATE_LABELS[dx.state]} (\`${dx.state}\`), row ${dx.ruleId}: ${dx.rule}` : 'none'}`,
    `- Outcome: ${run.outcome}`,
    '',
  ];
  if (run.note) out.push(`Note: ${run.note}`, '');
  if (dx) {
    out.push('## Checks', '', '| Check | Result | Summary | Evidence | Thresholds |', '|---|---|---|---|---|');
    for (const c of dx.checks) {
      const ev = Object.entries(c.evidence).map(([k, v]) => `${k}=${cell(v)}`).join('; ');
      const th = Object.entries(c.thresholds).map(([k, v]) => `${k}=${cell(v)}`).join('; ');
      out.push(`| \`${c.id}\` | ${c.outcome} | ${cell(c.summary)} | ${ev} | ${th} |`);
    }
    out.push('');
  }
  if (run.recall) {
    const r = run.recall;
    out.push('## Memory: similar past incidents', '', `Backend ${r.backend}, namespace \`${r.namespace}\`. ${r.matches.length} similar, ${r.recurrences} of the same state inside the window; recurring: ${r.recurring ? 'yes' : 'no'}.`, '');
    for (const m of r.matches) out.push(`- \`${m.runId}\` ${fmt(m.at, tz)}: ${m.summary} (similarity ${m.similarity}${m.grade ? `, graded ${m.grade}` : ''})`);
    out.push('');
  }
  const rp = run.repair;
  if (rp) {
    out.push('## Repair', '', `Scorer: ${rp.scorerKind}. Checkpoints: ${rp.checkpoints.map((c) => `${c.kind} \`${c.id}\``).join(', ') || 'none'}. Staged ${rp.staged}, written ${rp.written.length}, rolled back: ${rp.rolledBack ? 'yes' : 'no'}.`, '');
    for (const s of rp.steps) out.push(`1. \`${s.step}\` ${s.status} at ${fmt(s.at, tz)}: ${s.detail}`);
    out.push('');
    for (const v of rp.verifications) {
      out.push(`### Verification ${v.phase.replace('_', ' ')}: ${v.passed ? 'passed' : 'failed'}`, '');
      for (const c of v.checks) out.push(`- ${c.passed ? 'Pass' : 'Fail'}: ${c.summary}`);
      out.push('');
    }
    if (rp.compensation.length) out.push(`Written before the failed verification, for human review: ${rp.compensation.join(', ')}`, '');
  }
  if (run.escalation) {
    out.push('## Escalation', '', run.escalation.reason, '');
    for (const a of run.escalation.actions) out.push(`- ${a}`);
    out.push('');
  }
  const g = run.selfGrade;
  if (g) {
    out.push('## Self-grade of an earlier call', '', `Graded \`${g.gradedRunId}\` (${fmt(g.gradedRunAt, tz)}): call ${g.call.state} is **${g.call.grade}**. ${g.call.why}`);
    if (g.pick) out.push('', `Best-story pick: **${g.pick.grade}**. ${g.pick.why}`);
    out.push('');
  }
  if (run.followupErrors?.length) out.push('## Follow-up errors', '', ...run.followupErrors.map((e) => `- ${e}`), '');
  if (run.error) out.push('## Error', '', run.error, '');
  const c = run.cost;
  out.push('## Cost', '', `${c.httpRequests} pipeline HTTP requests, ${c.connectorRequests ?? 0} memory/archive requests, ${c.llmCalls} model calls, ${c.promptTokens + c.completionTokens} tokens, ${(c.durationMs / 1000).toFixed(1)} s.`, '');
  return out.join('\n');
}
