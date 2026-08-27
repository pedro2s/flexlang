/**
 * Teste do gate de performance (RFC-052 §5.1).
 *
 * O gate é a única parte do benchmark com lógica de decisão — e é ela que pode
 * reprovar um build. Este teste trava seu comportamento: um caso 3× mais lento
 * deve reprovar; um 5% mais lento deve passar; ruído abaixo do piso absoluto
 * nunca reprova.
 */
import { evaluateMetric, WARN_THRESHOLD, FAIL_THRESHOLD, type GateStatus, type CaseMetrics } from "../benchmarks/runner";

const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

let passed = 0;
let failed = 0;

function check(
    label: string,
    args: { current: number | null; baseline: number | null | undefined; unstable?: boolean; metric?: keyof CaseMetrics },
    expected: GateStatus,
): void {
    const { status } = evaluateMetric(args.current, args.baseline, args.unstable ?? false, args.metric ?? "interpretedMs");
    if (status === expected) {
        console.log(`  ${green("[PASS]")} ${label}`);
        passed++;
    } else {
        console.log(`  ${red("[FAIL]")} ${label} — esperado '${expected}', obtido '${status}'`);
        failed++;
    }
}

console.log("\n🧪 Gate de performance (RFC-052 §5.1)\n");

// --- §5.1: os dois casos citados explicitamente na RFC ---
check("3× mais lento reprova", { current: 3000, baseline: 1000 }, "fail");
check("5% mais lento passa", { current: 1050, baseline: 1000 }, "ok");

// --- Faixas do orçamento (§3.4) ---
check("melhora passa", { current: 500, baseline: 1000 }, "ok");
check("exatamente no baseline passa", { current: 1000, baseline: 1000 }, "ok");
check("+10% (limite do aviso) ainda passa", { current: 1000 * WARN_THRESHOLD, baseline: 1000 }, "ok");
check("+15% avisa sem reprovar", { current: 1150, baseline: 1000 }, "warn");
check("+25% (limite) ainda é aviso", { current: 1000 * FAIL_THRESHOLD, baseline: 1000 }, "warn");
check("+26% reprova", { current: 1260, baseline: 1000 }, "fail");

// --- Instabilidade não reprova (§3.3) ---
check("instável não reprova mesmo com regressão grande", { current: 3000, baseline: 1000, unstable: true }, "unstable");

// --- Piso absoluto de ruído: o falso positivo que tornaria o gate inútil ---
check("2ms → 3ms (+50%) é ruído, não regressão", { current: 3, baseline: 2, metric: "compiledMs" }, "ok");
check("2ms → 60ms ultrapassa o piso e reprova", { current: 60, baseline: 2, metric: "compiledMs" }, "fail");
check("build 500ms → 600ms (+20%) fica no piso", { current: 600, baseline: 500, metric: "buildMs" }, "ok");
check("build 500ms → 900ms reprova", { current: 900, baseline: 500, metric: "buildMs" }, "fail");
check("memória +5MB fica no piso", { current: 105 * 1024, baseline: 100 * 1024, metric: "peakMemKb" }, "ok");
check("memória 100MB → 200MB reprova", { current: 200 * 1024, baseline: 100 * 1024, metric: "peakMemKb" }, "fail");

// --- Ausências ---
check("caso novo (sem baseline) é sinalizado, não reprova", { current: 1000, baseline: undefined }, "new");
check("métrica não medida no ambiente é ignorada", { current: null, baseline: 1000 }, "ok");
check("baseline zero não divide por zero", { current: 1000, baseline: 0 }, "ok");

console.log(`\n${failed === 0 ? green("✅") : red("❌")} ${passed} passaram, ${failed} falharam.\n`);
process.exit(failed > 0 ? 1 : 0);
