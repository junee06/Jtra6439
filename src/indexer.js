/**
 * JavTrailers.com Catalog Indexer
 * Crawls https://javtrailers.com/videos?page=1..N
 * Supports --test, --all, --resume, --max-minutes, --check, and 80% heap handoff.
 */

import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { fileURLToPath } from 'node:url';
import { HttpClient } from './client.js';
import { parseVideosListPage } from './parser.js';
import {
    CATALOG_DIR,
    CATALOG_FILE,
    CHECKPOINT_PATH,
    DEFAULT_DELAY_MS
} from './config.js';

const MAX_CATALOG_PART_BYTES = 70 * 1024 * 1024; // Strictly under GitHub 100MB limit

const __filename = fileURLToPath(import.meta.url);

function parseArgs() {
    const args = process.argv.slice(2);
    const opts = {
        isTest: false,
        isCheck: false,
        resume: false,
        maxPages: Infinity,
        startPage: 1,
        maxMinutes: 270,
        concurrency: 6,
        delayMs: 80
    };

    let explicitPages = false;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--test') {
            opts.isTest = true;
            if (!explicitPages) opts.maxPages = 2;
        } else if (args[i] === '--check') {
            opts.isCheck = true;
        } else if (args[i] === '--resume') {
            opts.resume = true;
        } else if (args[i] === '--all') {
            opts.maxPages = Infinity;
        } else if (args[i] === '--pages' && args[i + 1]) {
            opts.maxPages = parseInt(args[i + 1], 10);
            explicitPages = true;
            i++;
        } else if (args[i] === '--start' && args[i + 1]) {
            opts.startPage = parseInt(args[i + 1], 10);
            i++;
        } else if (args[i] === '--max-minutes' && args[i + 1]) {
            const m = parseFloat(args[i + 1]);
            if (!isNaN(m) && m > 0) opts.maxMinutes = m;
            i++;
        } else if (args[i] === '--concurrency' && args[i + 1]) {
            const c = parseInt(args[i + 1], 10);
            if (!isNaN(c) && c > 0) opts.concurrency = Math.min(12, c);
            i++;
        } else if (args[i] === '--delay' && args[i + 1]) {
            opts.delayMs = parseInt(args[i + 1], 10);
            i++;
        }
    }
    return opts;
}

function loadCheckpoint() {
    if (fs.existsSync(CHECKPOINT_PATH)) {
        try {
            return JSON.parse(fs.readFileSync(CHECKPOINT_PATH, 'utf8'));
        } catch {}
    }
    return {
        catalog: { total_items: 0, total_pages: 0, pages_indexed: 0, is_complete: false, last_run: null },
        enrichment: { total_enriched: 0, failed_ids: [], last_run: null }
    };
}

function saveCheckpoint(state) {
    if (!fs.existsSync(path.dirname(CHECKPOINT_PATH))) {
        fs.mkdirSync(path.dirname(CHECKPOINT_PATH), { recursive: true });
    }
    const tmp = `${CHECKPOINT_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, CHECKPOINT_PATH);
}

function saveCatalogSharded(items, isTest = false) {
    if (!fs.existsSync(CATALOG_DIR)) {
        fs.mkdirSync(CATALOG_DIR, { recursive: true });
    }
    if (isTest) {
        const testPath = path.join(CATALOG_DIR, 'javtrailers_catalog_test.json');
        const tmp = `${testPath}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf8');
        fs.renameSync(tmp, testPath);
        return [path.basename(testPath)];
    }

    const writtenFiles = [];
    let partNum = 1;
    let chunk = [];
    let chunkBytes = 2;

    const flushChunk = () => {
        const fname = `javtrailers_catalog_part${partNum}.json`;
        const fpath = path.join(CATALOG_DIR, fname);
        const tmp = `${fpath}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(chunk, null, 2), 'utf8');
        fs.renameSync(tmp, fpath);
        writtenFiles.push(fname);
        partNum++;
        chunk = [];
        chunkBytes = 2;
    };

    for (const item of items) {
        const serialized = JSON.stringify(item, null, 2);
        const estBytes = Buffer.byteLength(serialized, 'utf8') + 4;
        if (chunkBytes + estBytes >= MAX_CATALOG_PART_BYTES && chunk.length > 0) {
            flushChunk();
        }
        chunk.push(item);
        chunkBytes += estBytes;
    }
    if (chunk.length > 0 || writtenFiles.length === 0) {
        flushChunk();
    }

    // Remove stale extra catalog part files if total parts shrank
    for (const f of fs.readdirSync(CATALOG_DIR)) {
        if (/^javtrailers_catalog_part\d+\.json$/.test(f) && !writtenFiles.includes(f)) {
            try { fs.unlinkSync(path.join(CATALOG_DIR, f)); } catch {}
        }
    }
    return writtenFiles;
}

export async function runIndexer() {
    const opts = parseArgs();
    const checkpoint = loadCheckpoint();

    if (opts.isCheck) {
        const cat = checkpoint.catalog || {};
        if (cat.is_complete === true || (cat.total_pages > 0 && cat.pages_indexed >= cat.total_pages)) {
            console.log('COMPLETE');
            process.exit(1);
        }
        console.log(`CONTINUE ${(cat.pages_indexed || 0) + 1}/${cat.total_pages || '?'}`);
        process.exit(0);
    }

    if (opts.resume && !opts.isTest && checkpoint.catalog?.pages_indexed) {
        if (checkpoint.catalog.is_complete) {
            console.log(`[Indexer] ✅ Catalog already 100% complete (${checkpoint.catalog.total_items} titles).`);
            return;
        }
        opts.startPage = Math.max(opts.startPage, checkpoint.catalog.pages_indexed + 1);
    }

    const startTime = Date.now();
    const maxExecutionMs = opts.maxMinutes * 60 * 1000;
    const client = new HttpClient({ delayMs: opts.delayMs });

    if (!fs.existsSync(CATALOG_DIR)) {
        fs.mkdirSync(CATALOG_DIR, { recursive: true });
    }

    const existingMap = new Map();
    if (opts.isTest) {
        const testPath = path.join(CATALOG_DIR, 'javtrailers_catalog_test.json');
        if (fs.existsSync(testPath)) {
            try {
                const currentItems = JSON.parse(fs.readFileSync(testPath, 'utf8'));
                if (Array.isArray(currentItems)) {
                    for (const it of currentItems) {
                        const key = String(it.content_id || it.id || '');
                        if (key) existingMap.set(key, it);
                    }
                }
            } catch {}
        }
    } else if (fs.existsSync(CATALOG_DIR)) {
        const partFiles = fs.readdirSync(CATALOG_DIR)
            .filter(f => /^javtrailers_catalog(?:_part\d+)?\.json$/.test(f))
            .sort((a, b) => {
                const na = parseInt((a.match(/\d+/) || ['0'])[0], 10);
                const nb = parseInt((b.match(/\d+/) || ['0'])[0], 10);
                return na - nb;
            });
        for (const f of partFiles) {
            try {
                const currentItems = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, f), 'utf8'));
                if (Array.isArray(currentItems)) {
                    for (const it of currentItems) {
                        const key = String(it.content_id || it.id || '');
                        if (key) existingMap.set(key, it);
                    }
                }
            } catch {}
        }
    }

    console.log(`\n======================================================`);
    console.log(`        🚀 JAVTRAILERS.COM CATALOG INDEXER            `);
    console.log(`======================================================`);
    console.log(`- Mode:         ${opts.isTest ? 'TEST' : 'PRODUCTION'}`);
    console.log(`- Start Page:   ${opts.startPage}${opts.resume ? ' (RESUMED)' : ''}`);
    console.log(`- Max Pages:    ${opts.maxPages === Infinity ? 'ALL' : opts.maxPages}`);
    console.log(`- Max Minutes:  ${opts.maxMinutes} mins`);
    console.log(`- Existing:     ${existingMap.size} titles`);
    console.log(`======================================================\n`);

    const firstHtml = await client.getVideosPage(opts.startPage);
    if (!firstHtml) {
        console.error(`[Indexer] ❌ Could not load page ${opts.startPage}.`);
        process.exit(1);
    }

    const firstParsed = parseVideosListPage(firstHtml, opts.startPage);
    const detectedTotalPages = Math.max(firstParsed.total_pages || 1, checkpoint.catalog?.total_pages || 1);
    const targetPages = (opts.maxPages === Infinity || opts.maxPages > detectedTotalPages)
        ? detectedTotalPages
        : opts.maxPages;

    console.log(`-> Detected ${detectedTotalPages} total pages (~${firstParsed.total_videos} videos). Target: pages ${opts.startPage}..${targetPages}\n`);

    const flushProgress = (pagesIndexed, isComplete = false) => {
        const allItems = Array.from(existingMap.values());
        saveCatalogSharded(allItems, opts.isTest);
        if (!opts.isTest) {
            checkpoint.catalog = {
                last_run: new Date().toISOString(),
                total_items: allItems.length,
                total_pages: detectedTotalPages,
                pages_indexed: pagesIndexed,
                is_complete: isComplete
            };
            saveCheckpoint(checkpoint);
        }
        return allItems;
    };

    let lastPageDone = opts.startPage - 1;
    let timedOut = false;
    let isTerminating = false;

    const handleExit = () => {
        if (isTerminating) return;
        isTerminating = true;
        console.log(`\n[Indexer] 💾 Saving catalog progress before exit (page ${lastPageDone})...`);
        flushProgress(lastPageDone, false);
        process.exit(0);
    };
    process.on('SIGINT', handleExit);
    process.on('SIGTERM', handleExit);

    let totalNew = 0;
    let pagesDoneCount = 0;
    let nextPage = opts.startPage;

    // Seed first page already fetched
    if (opts.startPage <= targetPages) {
        let pNew = 0;
        for (const item of firstParsed.items) {
            const key = String(item.content_id || item.id || '');
            if (!key) continue;
            if (!existingMap.has(key)) {
                existingMap.set(key, item);
                pNew++;
                totalNew++;
            } else {
                existingMap.set(key, { ...existingMap.get(key), ...item });
            }
        }
        lastPageDone = opts.startPage;
        nextPage = opts.startPage + 1;
        pagesDoneCount = 1;
        console.log(`  [Page ${opts.startPage}/${targetPages}] ✅ ${firstParsed.items.length} videos (${pNew} new).`);
    }

    const crawlWorker = async () => {
        while (!isTerminating && !timedOut) {
            if (Date.now() - startTime >= maxExecutionMs) {
                console.log(`\n⏳ Max execution time reached (${opts.maxMinutes} mins) at page ${lastPageDone}/${targetPages}.`);
                timedOut = true;
                break;
            }

            const page = nextPage++;
            if (page > targetPages) break;

            if (page % 50 === 0) {
                const hs = v8.getHeapStatistics();
                if (hs.used_heap_size / hs.heap_size_limit >= 0.80) {
                    console.log(`\n⚠️ Heap >= 80%. Saving & handing off to next workflow...`);
                    timedOut = true;
                    break;
                }
            }

            const html = await client.getVideosPage(page);
            if (!html) {
                console.log(`  [Page ${page}/${targetPages}] ❌ Failed.`);
                continue;
            }

            const parsed = parseVideosListPage(html, page);
            let pageNew = 0;

            for (const item of parsed.items) {
                const key = String(item.content_id || item.id || '');
                if (!key) continue;
                if (!existingMap.has(key)) {
                    existingMap.set(key, item);
                    pageNew++;
                    totalNew++;
                } else {
                    existingMap.set(key, { ...existingMap.get(key), ...item });
                }
            }

            if (page > lastPageDone) lastPageDone = page;
            pagesDoneCount++;
            if (pagesDoneCount <= 10 || pagesDoneCount % 25 === 0 || page === targetPages) {
                console.log(`  [Page ${page}/${targetPages}] ✅ ${parsed.items.length} videos (${pageNew} new) | Total: ${existingMap.size}`);
            }

            if (pagesDoneCount % 200 === 0) {
                flushProgress(lastPageDone, false);
                console.log(`  [Indexer] 💾 Checkpoint saved (${existingMap.size} titles, page ${lastPageDone})`);
            }
        }
    };

    const workerCount = opts.isTest ? 1 : opts.concurrency;
    await Promise.all(Array.from({ length: workerCount }, () => crawlWorker()));

    const completedAll = !timedOut && lastPageDone >= targetPages;
    const allItems = flushProgress(lastPageDone, completedAll);

    console.log(`\n======================================================`);
    console.log(`🎉 Catalog Run Complete! (${completedAll ? '100% DONE' : `Paused at page ${lastPageDone}/${targetPages}`})`);
    console.log(`- Total Titles Indexed: ${allItems.length} (+${totalNew} new)`);
    console.log(`======================================================\n`);
}

if (process.argv[1] && (path.resolve(process.argv[1]) === path.resolve(__filename) || process.argv[1].endsWith('indexer.js'))) {
    runIndexer().catch(err => {
        console.error('[Indexer] ❌ Fatal error:', err);
        process.exit(1);
    });
}
