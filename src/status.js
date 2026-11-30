import fs from 'node:fs';
import path from 'node:path';
import { CATALOG_DIR, CHECKPOINT_PATH } from './config.js';
import { loadAllCatalogItems } from './enricher.js';
import { PartitionManager } from './partition.js';

function runStatus() {
    console.log('\n======================================================');
    console.log('      🚀 JAVTRAILERS.COM DATABASE STATUS              ');
    console.log('======================================================\n');

    const hasProd = fs.existsSync(CATALOG_DIR) && fs.readdirSync(CATALOG_DIR).some(f => /^javtrailers_catalog(?:_part\d+)?\.json$/.test(f));
    const catalogItems = loadAllCatalogItems(!hasProd);
    console.log(`📁 CATALOG: ${catalogItems.length} titles`);

    const pm = new PartitionManager(undefined, undefined, { silent: true });
    const stats = pm.getStats();
    console.log(`📦 ENRICHED: ${stats.totalItems} titles (${stats.totalSizeMB} MB across ${stats.totalParts} part(s))`);

    let pending = 0;
    for (const c of catalogItems) {
        if (!pm.has(c.id, c.content_id, c.dvd_id)) pending++;
    }
    console.log(`📊 PENDING: ${pending} titles`);

    if (fs.existsSync(CHECKPOINT_PATH)) {
        try {
            const cp = JSON.parse(fs.readFileSync(CHECKPOINT_PATH, 'utf8'));
            if (cp.catalog) {
                console.log(`📑 PAGES: ${cp.catalog.pages_indexed || 0} / ${cp.catalog.total_pages || '?'} (complete: ${Boolean(cp.catalog.is_complete)})`);
            }
        } catch {}
    }
    console.log('\n======================================================\n');
}

runStatus();
