// @ts-check
'use strict';

/**
 * Format a clean Markdown + terminal report for an eval run, with optional comparison
 * against a baseline JSON result file.
 * @param {any} runResult
 * @param {any} [compareResult]
 */
function formatMarkdownReport(runResult, compareResult = null) {
  const lines = [];
  lines.push(`# Agent Tooling Eval Report — \`${runResult.profile}\``);
  lines.push('');
  lines.push(`- **Timestamp:** ${runResult.timestamp}`);
  lines.push(`- **Model:** \`${runResult.model}\``);
  lines.push(`- **Overall score:** **${runResult.overallScore}%** (${runResult.passedCases}/${runResult.totalCases} cases 100% pass)`);
  lines.push(`- **Failed bash commands across suite:** ${runResult.totalFailedBashCommands}`);
  lines.push(`- **Total cost:** $${runResult.totalCost.toFixed(4)} | **Total wall time:** ${(runResult.wallTimeMs / 1000).toFixed(1)}s`);
  if (compareResult) {
    const delta = runResult.overallScore - compareResult.overallScore;
    const sign = delta >= 0 ? '+' : '';
    const cmdDelta = runResult.totalFailedBashCommands - compareResult.totalFailedBashCommands;
    lines.push(
      `- **Delta vs \`${compareResult.profile}\`:** **${sign}${delta} pts** (${compareResult.overallScore}% -> ${runResult.overallScore}%), failed bash cmds: ${compareResult.totalFailedBashCommands} -> ${runResult.totalFailedBashCommands} (${cmdDelta >= 0 ? '+' : ''}${cmdDelta})`,
    );
  }
  lines.push('');

  const compareById = new Map((compareResult?.cases || []).map((c) => [c.id, c]));

  lines.push('| Case | Category | Score | Checks | Failed Cmds | Time |' + (compareResult ? ' Delta |' : ''));
  lines.push('|---|---|---:|---:|---:|---:|' + (compareResult ? '---:|' : ''));

  for (const c of runResult.cases) {
    const prev = compareById.get(c.id);
    const deltaCol = compareResult
      ? ` ${prev ? `${c.grade.score - prev.grade.score >= 0 ? '+' : ''}${c.grade.score - prev.grade.score}` : 'n/a'} |`
      : '';
    lines.push(
      `| \`${c.id}\` | ${c.category} | **${c.grade.score}%** | ${c.grade.passedCount}/${c.grade.totalChecks} | ${c.failedBashCount} | ${(c.durationMs / 1000).toFixed(1)}s |${deltaCol}`,
    );
  }

  lines.push('');
  lines.push('## Case details');
  lines.push('');
  for (const c of runResult.cases) {
    lines.push(`### \`${c.id}\` — ${c.title} (${c.grade.score}%)`);
    lines.push(`- **Fleet evidence:** ${c.fleetEvidence}`);
    lines.push(`- **Active instructions:** ${c.activeInstructions.length ? c.activeInstructions.join(', ') : '(none)'}`);
    lines.push(`- **Steps:** ${c.steps} | **Bash cmds:** ${c.bashCount} (failed: ${c.failedBashCount}) | **Cost:** $${c.cost.toFixed(4)}`);
    for (const chk of c.grade.checks) {
      const mark = chk.pass ? 'PASS' : 'FAIL';
      lines.push(`  - [${mark}] (${chk.weight}w) ${chk.label}${chk.detail ? ` — ${chk.detail}` : ''}`);
    }
    if (c.failedCommandsSample.length > 0) {
      lines.push('- **Failed commands observed:**');
      for (const fc of c.failedCommandsSample) {
        lines.push(`  - \`${fc.command.slice(0, 120)}\` (exit ${fc.exitCode}): ${fc.outputSnippet.slice(0, 160)}`);
      }
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

module.exports = {
  formatMarkdownReport,
};
