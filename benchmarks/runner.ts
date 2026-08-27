#!/usr/bin/env node

/**
 * RFC-052 — Suíte de Benchmarks FlexLang
 * Mede o tempo de execução interpretada de cada caso e compara contra o baseline.json.
 *
 * Uso:
 *   npx tsx benchmarks/runner.ts          # Executa e valida contra baseline
 *   npx tsx benchmarks/runner.ts --accept # Executa e regrava o baseline.json
 */

import { execSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOT = path.resolve(__dirname, "..");
const CASES_DIR = path.join(ROOT, "benchmarks", "cases");
const BASELINE_FILE = path.join(ROOT, "benchmarks", "baseline.json");
const CLI = path.join(ROOT, "src", "cli.ts");

const ACCEPT_MODE = process.argv.includes("--accept");
const RUNS = 5; // número de execuções para calcular mediana

// Tolerâncias do gate (conforme RFC-052 §3.4)
const WARN_THRESHOLD = 1.10;  // piora > 10% → aviso
const FAIL_THRESHOLD = 1.25;  // piora > 25% → reprova o build

interface BenchResult {
    case: string;
    medianMs: number;
    runs: number[];
    unstable: boolean;
}

interface Baseline {
    generatedAt: string;
    platform: string;
    node: string;
    cases: Record<string, { medianMs: number }>;
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2;
}

function runCase(caseFile: string): BenchResult {
    const caseName = path.basename(caseFile, ".flex");
    const runs: number[] = [];

    // Execução de aquecimento descartada (§3.3)
    spawnSync("npx", ["tsx", CLI, "run", caseFile], {
        cwd: ROOT,
        env: { ...process.env, FLEX_BENCH: "1" },
    });

    for (let i = 0; i < RUNS; i++) {
        const start = Date.now();
        const result = spawnSync("npx", ["tsx", CLI, "run", caseFile], {
            cwd: ROOT,
            env: { ...process.env, FLEX_BENCH: "1" },
        });
        const elapsed = Date.now() - start;

        if (result.status !== 0) {
            console.error(`❌ [${caseName}] Falhou na execução #${i + 1}:`);
            console.error(result.stderr?.toString() ?? "");
            process.exit(1);
        }
        runs.push(elapsed);
    }

    const med = median(runs);
    const max = Math.max(...runs);
    const min = Math.min(...runs);
    // Instável se dispersão > 20% da mediana (§3.3)
    const unstable = (max - min) > med * 0.20;

    return { case: caseName, medianMs: med, runs, unstable };
}

function formatMs(ms: number): string {
    return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(0)}ms`;
}

async function main() {
    const caseFiles = fs.readdirSync(CASES_DIR)
        .filter(f => f.endsWith(".flex"))
        .map(f => path.join(CASES_DIR, f))
        .sort();

    console.log(`\n📊 FlexLang Benchmark Suite (RFC-052)`);
    console.log(`   Modo: ${ACCEPT_MODE ? "✍️  Aceitando novo baseline" : "🔍 Validando contra baseline"}`);
    console.log(`   Casos: ${caseFiles.length} · Execuções por caso: ${RUNS + 1} (1 aquecimento + ${RUNS} medidas)\n`);

    const results: BenchResult[] = [];

    for (const caseFile of caseFiles) {
        const caseName = path.basename(caseFile, ".flex");
        process.stdout.write(`  ⏱  ${caseName.padEnd(20)} `);
        const result = runCase(caseFile);
        results.push(result);

        const unstableTag = result.unstable ? " ⚠️ instável" : "";
        console.log(`${formatMs(result.medianMs)}${unstableTag}`);
    }

    console.log();

    if (ACCEPT_MODE) {
        // Regrava o baseline
        const baseline: Baseline = {
            generatedAt: new Date().toISOString(),
            platform: `${os.platform()}-${os.arch()}`,
            node: process.version,
            cases: {},
        };
        for (const r of results) {
            baseline.cases[r.case] = { medianMs: r.medianMs };
        }
        fs.writeFileSync(BASELINE_FILE, JSON.stringify(baseline, null, 2) + "\n");
        console.log(`✅ baseline.json regravado com ${results.length} casos.\n`);
        return;
    }

    // Validação contra o baseline existente
    if (!fs.existsSync(BASELINE_FILE)) {
        console.log(`⚠️  baseline.json não encontrado. Execute com --accept primeiro para gerar.\n`);
        process.exit(0);
    }

    const baseline: Baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, "utf-8"));
    let anyFail = false;

    console.log("  Comparação contra baseline:\n");
    console.log("  " + "Caso".padEnd(22) + "Baseline".padEnd(12) + "Atual".padEnd(12) + "Δ".padEnd(10) + "Status");
    console.log("  " + "─".repeat(64));

    for (const r of results) {
        const base = baseline.cases[r.case];
        if (!base) {
            console.log(`  ${r.case.padEnd(22)} ${"(novo)".padEnd(12)} ${formatMs(r.medianMs).padEnd(12)} ${"".padEnd(10)} ⚠️  novo caso`);
            continue;
        }

        const ratio = r.medianMs / base.medianMs;
        const delta = ratio >= 1 ? `+${((ratio - 1) * 100).toFixed(1)}%` : `-${((1 - ratio) * 100).toFixed(1)}%`;

        let status: string;
        if (r.unstable) {
            status = "⚠️  instável";
        } else if (ratio > FAIL_THRESHOLD) {
            status = "❌ REPROVADO";
            anyFail = true;
        } else if (ratio > WARN_THRESHOLD) {
            status = "⚠️  aviso";
        } else {
            status = "✅ ok";
        }

        console.log(`  ${r.case.padEnd(22)} ${formatMs(base.medianMs).padEnd(12)} ${formatMs(r.medianMs).padEnd(12)} ${delta.padEnd(10)} ${status}`);
    }

    console.log();

    if (anyFail) {
        console.error("❌ Performance abaixo do orçamento estabelecido no baseline.json (regressão > 25%).\n");
        process.exit(1);
    } else {
        console.log("✅ Todos os casos dentro do orçamento de performance.\n");
    }
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
