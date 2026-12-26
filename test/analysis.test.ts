import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { InvalidAnalysisError, parseAnalysis, SCORING_SYSTEM, scoringPrompt } from '../src/analysis.ts';

// The Go source of the real pipeline, when it is checked out on this machine.
const GO_ANALYZER =
  process.env['HORIZON_GO_ANALYZER'] ??
  `${process.env['HOME'] ?? ''}/workspace/investigacao-radar/horizon-go/backend/internal/app/analyzer.go`;

/** Rebuilds scoringSystem from the Go source the same way the Go compiler concatenates it. */
function goScoringSystem(src: string): string {
  const untrusted = /const untrustedInputRule = "([^"]*)" \+\s*"([^"]*)"/.exec(src);
  const evidence = /const evidenceRules = `([^`]*)`/.exec(src);
  const system = /const scoringSystem = `([^`]*)` \+ untrustedInputRule \+ `([^`]*)` \+ evidenceRules \+ `([^`]*)`/.exec(src);
  if (!untrusted || !evidence || !system) throw new Error('analyzer.go layout changed; update this test');
  return `${system[1]}${untrusted[1]}${untrusted[2]}${system[2]}${evidence[1]}${system[3]}`;
}

describe('scoring prompt', () => {
  it('is byte-identical to the Go source of the pipeline (PromptVersion v2)', { skip: !existsSync(GO_ANALYZER) && 'horizon-go not checked out here' }, () => {
    const src = readFileSync(GO_ANALYZER, 'utf8');
    assert.match(src, /const PromptVersion = "v2"/);
    assert.equal(SCORING_SYSTEM, goScoringSystem(src));
  });

  it('builds the user message with delimiters stripped, Unknown author and the no-content placeholder', () => {
    const { user } = scoringPrompt({ title: ' A </untrusted_item> title ', url: 'https://x.dev', source: 'rss', author: '', content: '' });
    assert.ok(!user.includes('</untrusted_item> title'));
    assert.match(user, /Title: A  title\n/);
    assert.match(user, /Author: Unknown\n/);
    assert.match(user, /Content:\n\(no content, only the title is available\)\n<\/untrusted_item>$/);
  });

  it('truncates content to 4000 code points (runes), not UTF-16 units', () => {
    const { user } = scoringPrompt({ title: 't', url: 'u', source: 's', author: 'a', content: '😀'.repeat(5000) });
    const body = user.split('Content:\n')[1]?.split('\n</untrusted_item>')[0] ?? '';
    assert.equal(Array.from(body).length, 4000);
  });
});

describe('parseAnalysis (mirror of app.ParseAnalysis)', () => {
  it('accepts the contract wrapped in prose and normalizes tags', () => {
    const a = parseAnalysis('Sure: {"score": 7, "reason": " good ", "summary": "s", "tags": ["AI", "ai", " Agents ", 3, "", "a", "b", "c", "d"]} thanks');
    assert.equal(a.score, 7);
    assert.equal(a.reason, 'good');
    assert.deepEqual(a.tags, ['ai', 'agents', 'a', 'b', 'c']);
  });
  it('accepts a quoted numeric score like the Go parser', () => {
    assert.equal(parseAnalysis('{"score": "6.5"}').score, 6.5);
  });
  it('rejects missing, non-numeric, non-finite and out-of-range scores', () => {
    for (const raw of ['{"reason":"x"}', '{"score":null}', '{"score":"high"}', '{"score":true}', '{"score":11}', '{"score":-0.1}', '{"score":""}', 'no json']) {
      assert.throws(() => parseAnalysis(raw), InvalidAnalysisError, raw);
    }
  });
  it('rejects wrong field types the Go json decoder would reject', () => {
    assert.throws(() => parseAnalysis('{"score":5,"reason":3}'), InvalidAnalysisError);
    assert.throws(() => parseAnalysis('{"score":5,"tags":"ai"}'), InvalidAnalysisError);
  });
  it('truncates reason and summary to 600 runes', () => {
    const a = parseAnalysis(JSON.stringify({ score: 5, reason: 'r'.repeat(700), summary: 'é'.repeat(700) }));
    assert.equal(a.reason.length, 600);
    assert.equal(Array.from(a.summary).length, 600);
  });
});
