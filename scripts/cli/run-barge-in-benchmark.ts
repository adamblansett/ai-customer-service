#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  BargeInBenchmarkHarness,
  formatBargeInReportMarkdown,
  type BenchmarkProtocol,
} from '@customer-service/core';

interface CliOptions {
  iterations: number;
  warmupIterations: number;
  slaMs: number;
  protocols: BenchmarkProtocol[];
  json: boolean;
  markdown: boolean;
  writeDoc?: string;
  writeJson?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    iterations: 200,
    warmupIterations: 20,
    slaMs: 500,
    protocols: ['twilio', 'freeswitch'],
    json: false,
    markdown: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--iterations' && argv[i + 1]) {
      opts.iterations = Math.max(1, Number(argv[++i]));
    } else if (arg === '--warmup' && argv[i + 1]) {
      opts.warmupIterations = Math.max(0, Number(argv[++i]));
    } else if (arg === '--sla-ms' && argv[i + 1]) {
      opts.slaMs = Math.max(1, Number(argv[++i]));
    } else if (arg === '--protocols' && argv[i + 1]) {
      const requested = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter((s): s is BenchmarkProtocol => s === 'twilio' || s === 'freeswitch');
      if (requested.length > 0) opts.protocols = requested;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--markdown') {
      opts.markdown = true;
    } else if (arg === '--write-doc' && argv[i + 1]) {
      opts.writeDoc = argv[++i];
    } else if (arg === '--write-json' && argv[i + 1]) {
      opts.writeJson = argv[++i];
    }
  }

  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const harness = new BargeInBenchmarkHarness({
    iterations: opts.iterations,
    warmupIterations: opts.warmupIterations,
    slaThresholdMs: opts.slaMs,
    protocols: opts.protocols,
  });

  const report = await harness.run();
  const markdown = formatBargeInReportMarkdown(report);

  if (opts.writeDoc) {
    const absDocPath = path.resolve(process.cwd(), opts.writeDoc);
    fs.mkdirSync(path.dirname(absDocPath), { recursive: true });
    fs.writeFileSync(absDocPath, markdown, 'utf8');
  }

  if (opts.writeJson) {
    const absJsonPath = path.resolve(process.cwd(), opts.writeJson);
    fs.mkdirSync(path.dirname(absJsonPath), { recursive: true });
    fs.writeFileSync(absJsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (opts.markdown) {
    console.log(markdown);
  } else {
    for (const p of report.protocols) {
      console.log(
        `[Barge-In Benchmark] ${p.protocol.toUpperCase()} (${p.expectedClearCommand}): ` +
          `p50=${p.total.p50Ms.toFixed(4)}ms p95=${p.total.p95Ms.toFixed(4)}ms ` +
          `p99=${p.total.p99Ms.toFixed(4)}ms max=${p.total.maxMs.toFixed(4)}ms ` +
          `cancel=${p.ttsCancelSuccessCount}/${p.iterations} falsePos=${p.silenceFalsePositives} ` +
          `sla(<${p.slaThresholdMs}ms)=${p.slaPassed ? 'PASS' : 'FAIL'}`
      );
    }
  }

  if (!report.overallSlaPassed) {
    console.error(
      `Barge-In Latency SLA Gate FAILED: one or more protocols exceeded p95 < ${opts.slaMs}ms or failed interrupt verification.`
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Barge-in benchmark error:', err);
  process.exit(1);
});
