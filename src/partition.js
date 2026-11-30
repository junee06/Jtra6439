/**
 * JavTrailers Enriched Dataset Partition Manager
 * Manages sharded JSON files under 85 MB with lightweight memory mode
 * and per-worker file ownership to prevent OOM and git conflicts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ENRICHED_DIR, MAX_PART_SIZE_BYTES } from './config.js';

class EnrichedPart {
    constructor(filePath, partNum, items = []) {
        this.filePath = filePath;
        this.partNum = partNum;
        this.items = items;
        this.itemCount = Array.isArray(items) ? items.length : 0;
        this.dirty = false;
        this.size = 0;
    }
}

export class PartitionManager {
    constructor(enrichedDir = ENRICHED_DIR, maxPartSizeBytes = MAX_PART_SIZE_BYTES, options = {}) {
        this.enrichedDir = enrichedDir;
        this.maxPartSizeBytes = maxPartSizeBytes;
        this.silent = options.silent ?? false;
        this.lightweight = options.lightweight ?? true;
        this.workerId = options.workerId ? parseInt(options.workerId, 10) : null;
        this.parts = [];
        this.ownedParts = [];
        this.allIds = new Set();
        this.allContentIds = new Set();
        this.allDvdIds = new Set();
        this.activePart = null;
        this._init();
    }

    _makePartFilename(partNum) {
        return this.workerId
            ? `javtrailers_enriched_w${this.workerId}_part${partNum}.json`
            : `javtrailers_enriched_part${partNum}.json`;
    }

    _init() {
        if (!fs.existsSync(this.enrichedDir)) {
            fs.mkdirSync(this.enrichedDir, { recursive: true });
        }

        const files = fs.readdirSync(this.enrichedDir);
        const partRegex = /^javtrailers_enriched(?:_w(\d+))?_part(\d+)\.json$/;
        const partFiles = [];

        for (const f of files) {
            const match = f.match(partRegex);
            if (match) {
                partFiles.push({
                    file: f,
                    fileWorkerId: match[1] ? parseInt(match[1], 10) : null,
                    partNum: parseInt(match[2], 10)
                });
            }
        }

        partFiles.sort((a, b) => {
            const wa = a.fileWorkerId ?? 0;
            const wb = b.fileWorkerId ?? 0;
            if (wa !== wb) return wa - wb;
            return a.partNum - b.partNum;
        });

        for (let pIdx = 0; pIdx < partFiles.length; pIdx++) {
            const pf = partFiles[pIdx];
            const fullPath = path.join(this.enrichedDir, pf.file);
            let items = [];
            try {
                items = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
                if (!Array.isArray(items)) items = [];
            } catch (err) {
                console.error(`[PartitionManager] ⚠️ Error loading ${pf.file}: ${err.message}`);
                items = [];
            }

            const stat = fs.statSync(fullPath);
            const isOwned = this.workerId ? pf.fileWorkerId === this.workerId : pf.fileWorkerId === null;
            const isLastOwned = isOwned && !partFiles.slice(pIdx + 1).some(x => (this.workerId ? x.fileWorkerId === this.workerId : x.fileWorkerId === null));
            const keepInMemory = !this.lightweight || (isLastOwned && stat.size < this.maxPartSizeBytes);

            const part = new EnrichedPart(fullPath, pf.partNum, keepInMemory ? items : null);
            part.itemCount = items.length;
            part.size = stat.size;
            this.parts.push(part);

            if (isOwned) {
                this.ownedParts.push(part);
            }

            for (const it of items) {
                if (!it) continue;
                if (it.id != null) this.allIds.add(String(it.id));
                if (it.content_id) this.allContentIds.add(String(it.content_id).toLowerCase());
                if (it.dvd_id) this.allDvdIds.add(String(it.dvd_id).toUpperCase());
            }
            items = null;
        }

        if (this.ownedParts.length === 0) {
            const initialPath = path.join(this.enrichedDir, this._makePartFilename(1));
            const p = new EnrichedPart(initialPath, 1, []);
            this.parts.push(p);
            this.ownedParts.push(p);
            this.activePart = p;
        } else {
            this.activePart = this.ownedParts[this.ownedParts.length - 1];
            if (this.activePart.size >= this.maxPartSizeBytes || this.activePart.items === null) {
                this._rotateNewPart();
            }
        }

        if (!this.silent) {
            const label = this.workerId ? ` [Worker ${this.workerId}]` : '';
            console.log(`[PartitionManager]${label} 📂 Loaded ${this.parts.length} partition(s). Total enriched: ${this.allContentIds.size}. Active: ${path.basename(this.activePart.filePath)} (${(this.activePart.size / (1024 * 1024)).toFixed(1)} MB)`);
        }
    }

    _rotateNewPart() {
        const prevPart = this.activePart;
        if (this.lightweight && prevPart && !prevPart.dirty && Array.isArray(prevPart.items)) {
            prevPart.itemCount = prevPart.items.length;
            prevPart.items = null;
        }
        const nextNum = this.ownedParts.length + 1;
        const nextPath = path.join(this.enrichedDir, this._makePartFilename(nextNum));
        console.log(`[PartitionManager] 📦 Creating ${path.basename(nextPath)}`);
        const newPart = new EnrichedPart(nextPath, nextNum, []);
        this.parts.push(newPart);
        this.ownedParts.push(newPart);
        this.activePart = newPart;
    }

    has(id, contentId, dvdId) {
        if (contentId && this.allContentIds.has(String(contentId).toLowerCase())) return true;
        if (id != null && this.allIds.has(String(id))) return true;
        if (dvdId && this.allDvdIds.has(String(dvdId).toUpperCase())) return true;
        return false;
    }

    add(item) {
        if (!item) return;
        const estBytes = JSON.stringify(item).length + 4;
        if (this.activePart.size + estBytes >= this.maxPartSizeBytes && this.activePart.items.length > 0) {
            this.flush();
            this._rotateNewPart();
        }

        this.activePart.items.push(item);
        this.activePart.itemCount = this.activePart.items.length;
        this.activePart.dirty = true;
        this.activePart.size += estBytes;

        if (item.id != null) this.allIds.add(String(item.id));
        if (item.content_id) this.allContentIds.add(String(item.content_id).toLowerCase());
        if (item.dvd_id) this.allDvdIds.add(String(item.dvd_id).toUpperCase());
    }

    flush() {
        for (const part of this.ownedParts) {
            if (part.dirty && Array.isArray(part.items)) {
                const tempPath = `${part.filePath}.tmp`;
                fs.writeFileSync(tempPath, JSON.stringify(part.items, null, 2), 'utf8');
                fs.renameSync(tempPath, part.filePath);
                part.dirty = false;
                part.size = fs.statSync(part.filePath).size;
            }
        }
    }

    getStats() {
        let totalItems = 0;
        let totalBytes = 0;
        const partsSummary = [];

        for (const part of this.parts) {
            const count = Array.isArray(part.items) ? part.items.length : (part.itemCount || 0);
            totalItems += count;
            totalBytes += part.size;
            partsSummary.push({
                file: path.basename(part.filePath),
                items: count,
                sizeMB: (part.size / (1024 * 1024)).toFixed(2)
            });
        }

        return {
            totalParts: this.parts.length,
            totalItems,
            totalSizeMB: (totalBytes / (1024 * 1024)).toFixed(2),
            partsSummary
        };
    }
}
