/**
 * JavTrailers.com Detail & Trailer Stream Enricher
 * Supports multi-worker sharding (--worker-id / --total-workers),
 * 85MB auto-partitioning, 8.5GB repo size guard, and 80% heap handoff.
 */

import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { fileURLToPath } from 'node:url';
import { HttpClient } from './client.js';
import { PartitionManager } from './partition.js';
import { parseVideoPage } from './parser.js';
import {
    CATALOG_DIR,
    DATA_DIR,
    ROOT_DIR,
    CHECKPOINT_PATH,
    DEFAULT_DELAY_MS
} from './config.js';

const __filename = fileURLToPath(import.meta.url);

export function belongsToWorker(item, workerId, totalWorkers) {
    if (!workerId || !totalWorkers || totalWorkers <= 1) return true;
    const key = String(item?.content_id || item?.id || item?.dvd_id || '0').toLowerCase();
    let hash = 0;
    for (let i = 0; i < key.length; i++) {
        hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
    }
    return (hash % totalWorkers) === (workerId - 1);
}

function getDirSizeBytes(dirPath) {
    if (!fs.existsSync(dirPath)) return 0;
    let total = 0;
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const full = path.join(dirPath, ent.name);
        try {
            if (ent.isDirectory()) total += getDirSizeBytes(full);
            else if (ent.isFile()) total += fs.statSync(full).size;
        } catch {}
    }
    return total;
}

function getRepoStorageBytes() {
    const dataBytes = getDirSizeBytes(DATA_DIR);
    const gitBytes = getDirSizeBytes(path.join(ROOT_DIR, '.git'));
    return { dataBytes, gitBytes, maxBytes: Math.max(dataBytes, gitBytes) };
}

function parseArgs() {
    const args = process.argv.slice(2);
    const opts = {
        isTest: false,
        limit: Infinity,
        delayMs: DEFAULT_DELAY_MS,
        maxMinutes: 270,
        maxPartMb: 85,
        maxRepoGb: 8.5,
        direction: 'desc',
        workerId: null,
        totalWorkers: 1
    };

    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--test') {
            opts.isTest = true;
            opts.limit = 3;
        } else if (args[i] === '--limit' && args[i + 1]) {
            const p = parseInt(args[i + 1], 10);
            opts.limit = p > 0 ? p : Infinity;
            i++;
        } else if (args[i] === '--delay' && args[i + 1]) {
            opts.delayMs = parseInt(args[i + 1], 10);
            i++;
        } else if (args[i] === '--max-minutes' && args[i + 1]) {
            opts.maxMinutes = parseFloat(args[i + 1]);
            i++;
        } else if (args[i] === '--max-part-mb' && args[i + 1]) {
            opts.maxPartMb = parseFloat(args[i + 1]);
            i++;
        } else if (args[i] === '--max-repo-gb' && args[i + 1]) {
            const g = parseFloat(args[i + 1]);
            if (!isNaN(g) && g > 0) opts.maxRepoGb = g;
            i++;
        } else if (args[i] === '--direction' && args[i + 1]) {
            opts.direction = args[i + 1].toLowerCase();
            i++;
        } else if (args[i] === '--worker-id' && args[i + 1]) {
            const w = parseInt(args[i + 1], 10);
            opts.workerId = w > 0 ? w : null;
            i++;
        } else if (args[i] === '--total-workers' && args[i + 1]) {
            const t = parseInt(args[i + 1], 10);
            opts.totalWorkers = t > 0 ? t : 1;
            i++;
        }
    }
    return opts;
}

function getCheckpointPath(workerId) {
    return workerId ? path.join(DATA_DIR, `checkpoint_w${workerId}.json`) : CHECKPOINT_PATH;
}

function loadCheckpoint(cpPath) {
    if (fs.existsSync(cpPath)) {
        try {
            return JSON.parse(fs.readFileSync(cpPath, 'utf8'));
        } catch {}
    }
    return { enrichment: { total_enriched: 0, failed_ids: [], last_run: null } };
}

function saveCheckpoint(state, cpPath) {
    if (!fs.existsSync(path.dirname(cpPath))) {
        fs.mkdirSync(path.dirname(cpPath), { recursive: true });
    }
    const tmp = `${cpPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, cpPath);
}

export function loadAllCatalogItems(isTest = false) {
    if (isTest) {
        const testPath = path.join(CATALOG_DIR, 'javtrailers_catalog_test.json');
        if (fs.existsSync(testPath)) {
            try {
                return JSON.parse(fs.readFileSync(testPath, 'utf8'));
            } catch {}
        }
    }

    const items = [];
    if (!fs.existsSync(CATALOG_DIR)) return items;

    const files = fs.readdirSync(CATALOG_DIR)
        .filter(f => /^javtrailers_catalog(?:_part\d+)?\.json$/.test(f))
        .sort();

    for (const f of files) {
        try {
            const arr = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, f), 'utf8'));
            if (Array.isArray(arr)) {
                if (files.length === 1) return arr;
                for (const it of arr) items.push(it);
            }
        } catch (e) {
            console.error(`[Enricher] Error loading ${f}: ${e.message}`);
        }
    }
    return items;
}

export async function runEnricher() {
    const opts = parseArgs();
    const startTime = Date.now();
    const maxExecutionMs = opts.maxMinutes * 60 * 1000;
    const maxPartSizeBytes = opts.maxPartMb * 1024 * 1024;
    const maxRepoBytes = opts.maxRepoGb * 1024 * 1024 * 1024;
    const cpPath = getCheckpointPath(opts.workerId);

    const initialStorage = getRepoStorageBytes();
    if (initialStorage.maxBytes >= maxRepoBytes) {
        console.log(`\n🛑 Repo size threshold reached (${(initialStorage.maxBytes / (1024 ** 3)).toFixed(2)} GB >= ${opts.maxRepoGb} GB). Stopping.`);
        return;
    }

    const client = new HttpClient({ delayMs: opts.delayMs });
    const partitionManager = new PartitionManager(undefined, maxPartSizeBytes, { workerId: opts.workerId });
    const checkpoint = loadCheckpoint(cpPath);
    if (!checkpoint.enrichment) checkpoint.enrichment = { total_enriched: 0, failed_ids: [], last_run: null };

    let pendingItems = [];
    let totalCatalogCount = 0;
    {
        const catalog = loadAllCatalogItems(opts.isTest);
        if (catalog.length === 0) {
            console.log('[Enricher] ⚠️ Catalog is empty. Run indexer first.');
            return;
        }
        totalCatalogCount = catalog.length;
        if (opts.direction === 'asc') catalog.reverse();
        pendingItems = catalog.filter(it =>
            !partitionManager.has(it.id, it.content_id, it.dvd_id) &&
            belongsToWorker(it, opts.workerId, opts.totalWorkers)
        );
    }

    console.log(`\n======================================================`);
    console.log(`       🚀 JAVTRAILERS.COM ENRICHMENT WORKER           `);
    console.log(`======================================================`);
    console.log(`- Mode:             ${opts.isTest ? 'TEST' : 'PRODUCTION'}`);
    if (opts.workerId && opts.totalWorkers > 1) {
        console.log(`- Worker Shard:     ${opts.workerId} / ${opts.totalWorkers}`);
    }
    console.log(`- Direction:        ${opts.direction.toUpperCase()}`);
    console.log(`- Total in Catalog: ${totalCatalogCount}`);
    console.log(`- Already Enriched: ${partitionManager.allContentIds.size}`);
    console.log(`- Pending (Shard):  ${pendingItems.length}`);
    console.log(`======================================================\n`);

    if (pendingItems.length === 0) {
        console.log('🎉 All items in this shard are enriched!');
        return;
    }

    let processedCount = 0;
    let successCount = 0;
    let failedCount = 0;
    const failedIds = [...(checkpoint.enrichment.failed_ids || [])];

    let isTerminating = false;
    const handleExit = () => {
        if (isTerminating) return;
        isTerminating = true;
        console.log('\n💾 Flushing partitions & checkpoint before exit...');
        partitionManager.flush();
        checkpoint.enrichment.total_enriched = partitionManager.allContentIds.size;
        checkpoint.enrichment.last_run = new Date().toISOString();
        checkpoint.enrichment.failed_ids = failedIds;
        saveCheckpoint(checkpoint, cpPath);
        process.exit(0);
    };
    process.on('SIGINT', handleExit);
    process.on('SIGTERM', handleExit);

    for (let i = 0; i < pendingItems.length && processedCount < opts.limit; i++) {
        if (Date.now() - startTime >= maxExecutionMs) {
            console.log(`\n⏳ Max execution time reached (${opts.maxMinutes} mins).`);
            break;
        }

        if (processedCount > 0 && processedCount % 10 === 0) {
            const hs = v8.getHeapStatistics();
            if (hs.used_heap_size / hs.heap_size_limit >= 0.80) {
                console.log('\n⚠️ Heap >= 80%. Flushing & handing off to next workflow...');
                break;
            }
        }

        const item = pendingItems[i];
        processedCount++;
        const label = `[${processedCount}/${Math.min(pendingItems.length, opts.limit)}]`;
        process.stdout.write(`${label} Enriching ${item.dvd_id || item.content_id}... `);

        try {
            const html = await client.getVideoDetail(item.url || item.content_id);
            if (!html) {
                console.log('❌ 404 / Empty');
                failedCount++;
                if (!failedIds.includes(item.content_id)) failedIds.push(item.content_id);
                continue;
            }

            const detail = parseVideoPage(html, item.url);
            if (!detail) {
                console.log('❌ Parse failed');
                failedCount++;
                if (!failedIds.includes(item.content_id)) failedIds.push(item.content_id);
                continue;
            }

            partitionManager.add(detail);
            successCount++;
            const hasTrailer = Boolean(detail.trailers?.dmm_hls || detail.trailers?.javtrailers_hls || detail.trailers?.mp4_streams?.length);
            console.log(`✅ "${(detail.title || '').slice(0, 32)}..." (trailer: ${hasTrailer ? 'YES' : 'NO'}, cast: ${detail.casts.length})`);

            if (successCount % 10 === 0) {
                partitionManager.flush();
                checkpoint.enrichment.total_enriched = partitionManager.allContentIds.size;
                checkpoint.enrichment.last_run = new Date().toISOString();
                saveCheckpoint(checkpoint, cpPath);

                if (getRepoStorageBytes().maxBytes >= maxRepoBytes) {
                    console.log(`\n🛑 Repo size >= ${opts.maxRepoGb} GB. Stopping gracefully.`);
                    break;
                }
            }
        } catch (err) {
            console.log(`❌ ${err.message}`);
            failedCount++;
            if (!failedIds.includes(item.content_id)) failedIds.push(item.content_id);
        }
    }

    partitionManager.flush();
    checkpoint.enrichment.total_enriched = partitionManager.allContentIds.size;
    checkpoint.enrichment.failed_ids = failedIds;
    checkpoint.enrichment.last_run = new Date().toISOString();
    saveCheckpoint(checkpoint, cpPath);

    console.log(`\n🎉 Batch Complete: ${processedCount} processed, ${successCount} saved, ${failedCount} failed.`);
}

if (process.argv[1] && (path.resolve(process.argv[1]) === path.resolve(__filename) || process.argv[1].endsWith('enricher.js'))) {
    runEnricher().catch(err => {
        console.error('[Enricher] ❌ Fatal:', err);
        process.exit(1);
    });
}
