// @ts-check
'use strict';

const { spawn, spawnSync } = require('child_process');

/**
 * Resolve absolute path to `opencode` using the host PATH once, so individual eval cases
 * can safely customize the child agent's `env.PATH` (e.g. hiding ~/.local/bin or ~/.elan/bin).
 */
const OPENCODE_BIN = (() => {
  const res = spawnSync('which', ['opencode'], { encoding: 'utf8' });
  const p = (res.stdout || '').trim().split(/\r?\n/)[0];
  return p || 'opencode';
})();

/**
 * Parse NDJSON lines produced by `opencode run --format json`.
 * @param {string} stdout
 */
function parseOpenCodeTrace(stdout) {
  const events = [];
  const toolCalls = [];
  const bashCommands = [];
  const failedBashCommands = [];
  const textBlocks = [];
  let totalCost = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalReasoningTokens = 0;
  let steps = 0;
  let sessionId = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    events.push(evt);
    if (!sessionId && evt.sessionID) sessionId = evt.sessionID;

    const part = evt.part || {};
    if (evt.type === 'text' && typeof part.text === 'string') {
      textBlocks.push(part.text);
    } else if (evt.type === 'step_finish') {
      steps += 1;
      if (typeof part.cost === 'number') totalCost += part.cost;
      if (part.tokens) {
        totalInputTokens += Number(part.tokens.input || 0);
        totalOutputTokens += Number(part.tokens.output || 0);
        totalReasoningTokens += Number(part.tokens.reasoning || 0);
      }
    } else if (evt.type === 'tool_use') {
      const state = part.state || {};
      const input = state.input || {};
      const meta = state.metadata || {};
      const exitCode = typeof meta.exit === 'number'
        ? meta.exit
        : state.status === 'error'
          ? 1
          : 0;
      const output = typeof state.output === 'string'
        ? state.output
        : typeof meta.output === 'string'
          ? meta.output
          : '';
      const entry = {
        tool: String(part.tool || ''),
        status: String(state.status || ''),
        input,
        output,
        exitCode,
        error: typeof state.error === 'string' ? state.error : '',
      };
      toolCalls.push(entry);
      if (entry.tool === 'bash') {
        const cmd = String(input.command || '');
        const bashEntry = {
          command: cmd,
          exitCode,
          status: entry.status,
          output,
          error: entry.error,
        };
        bashCommands.push(bashEntry);
        if (exitCode !== 0 || entry.status === 'error') {
          failedBashCommands.push(bashEntry);
        }
      }
    }
  }

  return {
    sessionId,
    steps,
    toolCalls,
    bashCommands,
    failedBashCommands,
    textBlocks,
    finalText: textBlocks.join('\n\n').trim(),
    totalCost,
    tokens: {
      input: totalInputTokens,
      output: totalOutputTokens,
      reasoning: totalReasoningTokens,
    },
    eventCount: events.length,
  };
}

/**
 * Run a live agent trial inside `workspaceDir` via `opencode run --format json`.
 * @param {{
 *   workspaceDir: string,
 *   env: NodeJS.ProcessEnv,
 *   model: string,
 *   prompt: string,
 *   timeoutMs: number,
 * }} opts
 */
function runOpenCodeAgent({ workspaceDir, env, model, prompt, timeoutMs }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const args = [
      'run',
      '--dir',
      workspaceDir,
      '--agent',
      'eval',
      '--format',
      'json',
      '--pure',
      '-m',
      model,
      prompt,
    ];

    const child = spawn(OPENCODE_BIN, args, {
      cwd: workspaceDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 3000);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      const trace = parseOpenCodeTrace(stdout);
      resolve({
        exitCode: code,
        signal,
        timedOut,
        durationMs,
        stdout,
        stderr,
        trace,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      resolve({
        exitCode: -1,
        signal: null,
        timedOut: false,
        durationMs,
        stdout,
        stderr: `${stderr}\n${err.message}`,
        trace: parseOpenCodeTrace(stdout),
      });
    });
  });
}

module.exports = {
  parseOpenCodeTrace,
  runOpenCodeAgent,
};
