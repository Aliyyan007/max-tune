// Worker entrypoint wrapper. It must dynamically import the real worker only
// AFTER optional fleet bootstrap completes: lib/queue.ts reads Redis and job
// encryption environment variables at module-evaluation time, so a static
// import would make bootstrap ineffective.
import { bootstrapWorkerEnvironment } from '../lib/fleet-config';

async function main() {
    const result = await bootstrapWorkerEnvironment();
    if (result.bootstrapped) {
        console.log(`[worker] fleet bootstrap OK — filled ${result.appliedKeys.length} missing env value${result.appliedKeys.length === 1 ? '' : 's'} from ${result.endpoint}`);
    } else if ((process.env.MAXTUNE_MAIN_URL || process.env.WORKER_BOOTSTRAP_URL) && (process.env.WORKER_SHARED_KEY || process.env.FLEET_SHARED_KEY)) {
        console.warn(`[worker] fleet bootstrap failed: ${result.reason}; falling back to direct environment configuration`);
    }
    await import('./index');
}

main().catch((e) => {
    console.error(`[worker] bootstrap fatal: ${e?.message ?? e}`);
    process.exit(1);
});
