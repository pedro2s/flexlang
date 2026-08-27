#!/usr/bin/env node

/**
 * RFC-052 — Suíte de Benchmarks FlexLang
 *
 * Mede, para cada caso, as quatro métricas da RFC-052 §3.2:
 *   - tempo interpretado (`flex run`)   → o ciclo de desenvolvimento
 *   - tempo compilado (binário Go)      → a produção
 *   - tempo de `flex build`             → o custo pago a cada deploy
 *   - pico de memória (interpretado)    → vazamento por reload no --watch
 *
 * e compara contra `baseline.json` aplicando o orçamento de performance (§3.4).
 *
 * Uso:
 *   npx tsx benchmarks/runner.ts          # Executa e valida contra baseline
 *   npx tsx benchmarks/runner.ts --accept # Executa e regrava o baseline.json
 */

import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOT = path.resolve(__dirname, "..");
const CASES_DIR = path.join(ROOT, "benchmarks", "cases");
const BASELINE_FILE = path.join(ROOT, "benchmarks", "baseline.json");
const BUILD_DIR = path.join(ROOT, "build");
const CLI = path.join(ROOT, "src", "cli.ts");

const ACCEPT_MODE = process.argv.includes("--accept");
const RUNS = 5; // execuções medidas (além do aquecimento descartado)

// Tolerâncias do gate (RFC-052 §3.4)
export const WARN_THRESHOLD = 1.10; // piora > 10% → aviso
export const FAIL_THRESHOLD = 1.25; // piora > 25% → reprova o build
const UNSTABLE_SPREAD = 0.20;       // dispersão > 20% da mediana → instável (§3.3)

/**
 * Piso absoluto de ruído por métrica. Uma variação percentual só é considerada
 * regressão se a diferença absoluta também ultrapassar este piso.
 *
 * Sem isso o gate é inútil na prática: os binários Go rodam em 2–30ms, onde a
 * granularidade do timer e o custo de criar o processo dominam — uma oscilação
 * de 1ms vira "+50%" e reprova o build sem nenhuma mudança de código. A RFC-052
 * §3.4 já previa que um gate com falso positivo é um gate que alguém desliga na
 * primeira semana.
 */
const NOISE_FLOOR: Record<keyof CaseMetrics, number> = {
    interpretedMs: 50,     // 50ms
    compiledMs: 50,        // 50ms
    buildMs: 150,          // build varia mais (I/O, cache do Go)
    peakMemKb: 10 * 1024,  // 10MB
};

/** As quatro métricas da §3.2. `null` = não medida neste ambiente. */
export interface CaseMetrics {
    interpretedMs: number;
    peakMemKb: number | null;
    buildMs: number | null;
    compiledMs: number | null;
}

export interface BenchResult {
    case: string;
    metrics: CaseMetrics;
    /** Instabilidade medida por métrica — cada uma tem sua própria dispersão. */
    unstable: Partial<Record<keyof CaseMetrics, boolean>>;
}

interface Baseline {
    generatedAt: string;
    platform: string;
    node: string;
    go: string | null;
    cases: Record<string, Partial<CaseMetrics>>;
}

export type GateStatus = "ok" | "warn" | "fail" | "unstable" | "new";

export interface GateRow {
    metric: keyof CaseMetrics;
    baseline: number | null;
    current: number | null;
    ratio: number | null;
    status: GateStatus;
}

/**
 * Avalia uma métrica contra o baseline. Função pura — é o núcleo do gate e o
 * alvo do teste automatizado (RFC-052 §5.1).
 */
export function evaluateMetric(
    current: number | null,
    baseline: number | null | undefined,
    unstable: boolean,
    metric: keyof CaseMetrics = "interpretedMs",
): { ratio: number | null; status: GateStatus } {
    if (current === null || current === undefined) return { ratio: null, status: "ok" };
    if (baseline === null || baseline === undefined) return { ratio: null, status: "new" };
    if (baseline === 0) return { ratio: null, status: "ok" };

    const ratio = current / baseline;

    // Abaixo do piso de ruído, a variação percentual não é informação.
    if (Math.abs(current - baseline) < NOISE_FLOOR[metric]) return { ratio, status: "ok" };

    if (unstable) return { ratio, status: "unstable" };
    if (ratio > FAIL_THRESHOLD) return { ratio, status: "fail" };
    if (ratio > WARN_THRESHOLD) return { ratio, status: "warn" };
    return { ratio, status: "ok" };
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function isUnstable(runs: number[], med: number): boolean {
    return Math.max(...runs) - Math.min(...runs) > med * UNSTABLE_SPREAD;
}

// --- Detecção de capacidades do ambiente (§5.3: não pode exigir toolchain completo) ---

function hasGo(): boolean {
    return spawnSync("go", ["version"], { stdio: "pipe" }).status === 0;
}

function goVersion(): string | null {
    const r = spawnSync("go", ["version"], { stdio: "pipe" });
    return r.status === 0 ? r.stdout.toString().trim() : null;
}

/** GNU time (`/usr/bin/time -f %M`) é a fonte de pico de RSS; ausente em alguns SOs. */
function hasGnuTime(): boolean {
    const r = spawnSync("/usr/bin/time", ["-f", "%M", "true"], { stdio: "pipe" });
    return r.status === 0 && /^\d+$/.test(r.stderr.toString().trim());
}

// --- Medição ---

/** Executa o caso interpretado, medindo tempo e (quando possível) pico de RSS. */
function measureInterpreted(caseFile: string, caseName: string, withMem: boolean) {
    const cmd = (): { status: number | null; stderr: string; elapsed: number } => {
        const start = Date.now();
        const r = withMem
            ? spawnSync("/usr/bin/time", ["-f", "%M", "npx", "tsx", CLI, "run", caseFile], {
                  cwd: ROOT,
                  env: { ...process.env, FLEX_BENCH: "1" },
              })
            : spawnSync("npx", ["tsx", CLI, "run", caseFile], {
                  cwd: ROOT,
                  env: { ...process.env, FLEX_BENCH: "1" },
              });
        return { status: r.status, stderr: r.stderr?.toString() ?? "", elapsed: Date.now() - start };
    };

    cmd(); // aquecimento descartado (§3.3)

    const times: number[] = [];
    const mems: number[] = [];

    for (let i = 0; i < RUNS; i++) {
        const { status, stderr, elapsed } = cmd();
        if (status !== 0) {
            console.error(`\n❌ [${caseName}] falhou na execução interpretada #${i + 1}:`);
            console.error(stderr);
            process.exit(1);
        }
        times.push(elapsed);
        if (withMem) {
            // GNU time escreve o %M na última linha do stderr
            const last = stderr.trim().split("\n").pop() ?? "";
            const kb = parseInt(last.trim(), 10);
            if (Number.isFinite(kb)) mems.push(kb);
        }
    }

    const med = median(times);
    return {
        medianMs: med,
        unstable: isUnstable(times, med),
        peakMemKb: mems.length > 0 ? median(mems) : null,
    };
}

/** Compila com `flex build` e mede o binário Go resultante. */
function measureCompiled(caseFile: string, caseName: string) {
    const buildStart = Date.now();
    const build = spawnSync("npx", ["tsx", CLI, "build", caseFile], {
        cwd: ROOT,
        env: { ...process.env, FLEX_BENCH: "1" },
    });
    const buildMs = Date.now() - buildStart;

    if (build.status !== 0) {
        console.error(`\n❌ [${caseName}] falhou em 'flex build':`);
        console.error(build.stderr?.toString() ?? "");
        process.exit(1);
    }

    const binary = path.join(BUILD_DIR, caseName);
    if (!fs.existsSync(binary)) {
        console.error(`\n❌ [${caseName}] binário não encontrado em ${binary}`);
        process.exit(1);
    }

    spawnSync(binary, [], { cwd: ROOT }); // aquecimento

    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
        const start = Date.now();
        const r = spawnSync(binary, [], { cwd: ROOT });
        const elapsed = Date.now() - start;
        if (r.status !== 0) {
            console.error(`\n❌ [${caseName}] binário falhou na execução #${i + 1}`);
            process.exit(1);
        }
        times.push(elapsed);
    }

    const med = median(times);
    return { buildMs, medianMs: med, unstable: isUnstable(times, med) };
}

// --- Formatação ---

function formatMs(ms: number): string {
    return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(0)}ms`;
}

function formatKb(kb: number): string {
    return kb >= 1024 ? `${(kb / 1024).toFixed(1)}MB` : `${kb}KB`;
}

function formatValue(metric: keyof CaseMetrics, v: number | null): string {
    if (v === null) return "—";
    return metric === "peakMemKb" ? formatKb(v) : formatMs(v);
}

const STATUS_LABEL: Record<GateStatus, string> = {
    ok: "✅ ok",
    warn: "⚠️  aviso",
    fail: "❌ REPROVADO",
    unstable: "⚠️  instável",
    new: "⚠️  novo",
};

const METRIC_LABEL: Record<keyof CaseMetrics, string> = {
    interpretedMs: "interpretado",
    compiledMs: "compilado",
    buildMs: "build",
    peakMemKb: "memória",
};

const METRIC_ORDER: (keyof CaseMetrics)[] = ["interpretedMs", "compiledMs", "buildMs", "peakMemKb"];

// --- Programa ---

async function main() {
    const caseFiles = fs
        .readdirSync(CASES_DIR)
        .filter(f => f.endsWith(".flex"))
        .map(f => path.join(CASES_DIR, f))
        .sort();

    const goAvailable = hasGo();
    const memAvailable = hasGnuTime();

    console.log(`\n📊 FlexLang Benchmark Suite (RFC-052)`);
    console.log(`   Modo: ${ACCEPT_MODE ? "✍️  Aceitando novo baseline" : "🔍 Validando contra baseline"}`);
    console.log(`   Casos: ${caseFiles.length} · Execuções por caso: ${RUNS + 1} (1 aquecimento + ${RUNS} medidas)`);

    if (!goAvailable) {
        console.log(`   ⚠️  Go não encontrado no PATH — casos compilados serão PULADOS (tempo de build e binário).`);
        console.log(`      Instale o Go para medir o modo de produção: https://go.dev/dl/`);
    }
    if (!memAvailable) {
        console.log(`   ⚠️  GNU time (/usr/bin/time -f) indisponível — pico de memória será PULADO.`);
    }
    console.log();

    const results: BenchResult[] = [];

    for (const caseFile of caseFiles) {
        const caseName = path.basename(caseFile, ".flex");
        process.stdout.write(`  ⏱  ${caseName.padEnd(18)} `);

        const interp = measureInterpreted(caseFile, caseName, memAvailable);
        const comp = goAvailable ? measureCompiled(caseFile, caseName) : null;

        const metrics: CaseMetrics = {
            interpretedMs: interp.medianMs,
            peakMemKb: interp.peakMemKb,
            buildMs: comp?.buildMs ?? null,
            compiledMs: comp?.medianMs ?? null,
        };

        results.push({
            case: caseName,
            metrics,
            unstable: { interpretedMs: interp.unstable, compiledMs: comp?.unstable ?? false },
        });

        const parts = [`interp ${formatMs(metrics.interpretedMs)}`];
        if (metrics.compiledMs !== null) parts.push(`compil ${formatMs(metrics.compiledMs)}`);
        if (metrics.peakMemKb !== null) parts.push(`mem ${formatKb(metrics.peakMemKb)}`);
        console.log(parts.join(" · ") + (interp.unstable ? " ⚠️ instável" : ""));
    }

    console.log();

    if (ACCEPT_MODE) {
        const baseline: Baseline = {
            generatedAt: new Date().toISOString(),
            platform: `${os.platform()}-${os.arch()}`,
            node: process.version,
            go: goVersion(),
            cases: {},
        };
        for (const r of results) {
            // Métricas não medidas neste ambiente ficam fora do baseline, para não
            // gravar `null` que depois seria comparado como regressão.
            const entry: Partial<CaseMetrics> = { interpretedMs: r.metrics.interpretedMs };
            if (r.metrics.compiledMs !== null) entry.compiledMs = r.metrics.compiledMs;
            if (r.metrics.buildMs !== null) entry.buildMs = r.metrics.buildMs;
            if (r.metrics.peakMemKb !== null) entry.peakMemKb = r.metrics.peakMemKb;
            baseline.cases[r.case] = entry;
        }
        fs.writeFileSync(BASELINE_FILE, JSON.stringify(baseline, null, 2) + "\n");
        console.log(`✅ baseline.json regravado com ${results.length} casos.\n`);
        return;
    }

    if (!fs.existsSync(BASELINE_FILE)) {
        console.log(`⚠️  baseline.json não encontrado. Execute com --accept primeiro para gerar.\n`);
        process.exit(0);
    }

    const baseline: Baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, "utf-8"));
    let anyFail = false;

    console.log("  Comparação contra baseline:\n");
    console.log(
        "  " + "Caso".padEnd(18) + "Métrica".padEnd(15) + "Baseline".padEnd(11) + "Atual".padEnd(11) + "Δ".padEnd(10) + "Status",
    );
    console.log("  " + "─".repeat(73));

    for (const r of results) {
        const base = baseline.cases[r.case];
        let first = true;

        for (const metric of METRIC_ORDER) {
            const current = r.metrics[metric];
            if (current === null) continue; // não medida neste ambiente

            const unstable = r.unstable[metric] ?? false;
            const { ratio, status } = evaluateMetric(current, base?.[metric], unstable, metric);
            if (status === "fail") anyFail = true;

            const delta =
                ratio === null ? "—" : ratio >= 1 ? `+${((ratio - 1) * 100).toFixed(1)}%` : `-${((1 - ratio) * 100).toFixed(1)}%`;
            const baseStr = base?.[metric] !== undefined ? formatValue(metric, base[metric]!) : "(novo)";

            console.log(
                "  " +
                    (first ? r.case : "").padEnd(18) +
                    METRIC_LABEL[metric].padEnd(15) +
                    baseStr.padEnd(11) +
                    formatValue(metric, current).padEnd(11) +
                    delta.padEnd(10) +
                    STATUS_LABEL[status],
            );
            first = false;
        }
    }

    // A razão interpretado/compilado orienta o investimento no interpretador (§3.2).
    const withBoth = results.filter(r => r.metrics.compiledMs !== null && r.metrics.compiledMs > 0);
    if (withBoth.length > 0) {
        const ratios = withBoth.map(r => r.metrics.interpretedMs / r.metrics.compiledMs!);
        console.log(`\n  Razão interpretado/compilado: mediana ${median(ratios).toFixed(0)}×`);
    }

    console.log();

    if (anyFail) {
        console.error("❌ Performance abaixo do orçamento estabelecido no baseline.json (regressão > 25%).\n");
        process.exit(1);
    }
    console.log("✅ Todos os casos dentro do orçamento de performance.\n");
}

// Só executa quando chamado diretamente — permite importar as funções no teste do gate.
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    main().catch(err => {
        console.error(err);
        process.exit(1);
    });
}
