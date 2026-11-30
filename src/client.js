import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
    BASE_URL,
    HEADERS,
    DEFAULT_DELAY_MS,
    TIMEOUT_MS,
    MAX_RETRIES
} from './config.js';

const execFileAsync = promisify(execFile);
const CURL_BIN = process.platform === 'win32' ? 'curl.exe' : 'curl';

export class HttpClient {
    constructor(options = {}) {
        this.delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
        this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
        this.maxRetries = options.maxRetries ?? MAX_RETRIES;
        this.headers = { ...HEADERS, ...(options.headers || {}) };
        this.lastRequestTime = 0;
    }

    async throttle() {
        const now = Date.now();
        const elapsed = now - this.lastRequestTime;
        if (elapsed < this.delayMs) {
            await new Promise(resolve => setTimeout(resolve, this.delayMs - elapsed));
        }
        this.lastRequestTime = Date.now();
    }

    async getHtml(url, customHeaders = {}, retries = this.maxRetries) {
        const timeoutSec = Math.max(5, Math.ceil(this.timeoutMs / 1000));
        const effectiveHeaders = { ...this.headers, ...customHeaders };
        const headerArgs = [];
        for (const [k, v] of Object.entries(effectiveHeaders)) {
            if (k.toLowerCase() !== 'user-agent' && v) {
                headerArgs.push('-H', `${k}: ${v}`);
            }
        }

        const curlArgs = [
            '-sL',
            '--compressed',
            '--max-time', String(timeoutSec),
            '-w', '\n__HTTP_STATUS__:%{http_code}',
            '-A', effectiveHeaders['User-Agent'] || this.headers['User-Agent'],
            ...headerArgs,
            url
        ];

        let lastError = null;
        for (let attempt = 1; attempt <= retries; attempt++) {
            await this.throttle();

            try {
                const { stdout } = await execFileAsync(CURL_BIN, curlArgs, {
                    maxBuffer: 40 * 1024 * 1024,
                    windowsHide: true
                });

                if (stdout) {
                    const statusIdx = stdout.lastIndexOf('__HTTP_STATUS__:');
                    let statusCode = 200;
                    let body = stdout;
                    if (statusIdx !== -1) {
                        body = stdout.slice(0, statusIdx);
                        statusCode = parseInt(stdout.slice(statusIdx + '__HTTP_STATUS__:'.length).trim(), 10) || 0;
                    }

                    if (statusCode === 404) return null;
                    if (statusCode === 429 || statusCode >= 500) {
                        const waitMs = 2500 * attempt;
                        await new Promise(r => setTimeout(r, waitMs));
                        continue;
                    }
                    if (statusCode >= 200 && statusCode < 300) {
                        if (body.includes('Just a moment...') && body.length < 25000) {
                            await new Promise(r => setTimeout(r, 3000 * attempt));
                            continue;
                        }
                        return body;
                    }
                    lastError = new Error(`HTTP ${statusCode}`);
                }
            } catch (err) {
                lastError = err;
                try {
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
                    const res = await fetch(url, { headers: effectiveHeaders, signal: controller.signal });
                    clearTimeout(timer);
                    if (res.status === 404) return null;
                    if (res.ok) return await res.text();
                    lastError = new Error(`HTTP ${res.status}`);
                } catch (fetchErr) {
                    lastError = fetchErr;
                }
            }

            if (attempt < retries) {
                await new Promise(r => setTimeout(r, 1200 * attempt));
            }
        }

        if (lastError) {
            console.warn(`[Client] Failed GET ${url}: ${lastError.message}`);
        }
        return null;
    }

    async getVideosPage(page = 1) {
        return await this.getHtml(`${BASE_URL}/videos?page=${page}`, {
            Referer: `${BASE_URL}/videos`
        });
    }

    async getVideoDetail(urlOrContentId) {
        const fullUrl = String(urlOrContentId).startsWith('http')
            ? urlOrContentId
            : `${BASE_URL}/video/${String(urlOrContentId).replace(/^\/+/, '')}`;
        return await this.getHtml(fullUrl, {
            Referer: `${BASE_URL}/videos`
        });
    }
}
