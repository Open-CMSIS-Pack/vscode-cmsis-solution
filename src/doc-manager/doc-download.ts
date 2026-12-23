/**
 * Copyright 2026 Arm Limited
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ReadableStream } from 'node:stream/web';
import { URL } from 'node:url';
import type { CsolutionApiV3 } from '../../api/csolution';
import { DocumentFailure } from './document-info';

interface ArmResource {
    href?: string;
    name?: string;
    extension?: string;
    contentType?: string;
}

interface ArmMetadata {
    version?: string;
    versionLabel?: string;
    _links?: { resources?: ArmResource[] };
}

function temporarySibling(destination: string): string {
    return path.join(path.dirname(destination), `.${randomBytes(8).toString('hex')}.part`);
}

export class DocDownload {
    private async getArmPdf(metadataUrl: URL, id: string, signal: AbortSignal) {
        const response = await this.fetchResponse(metadataUrl, signal, 'application/json');
        const metadata = await response.json() as ArmMetadata;
        const resources = metadata._links?.resources?.filter(resource => resource.href
            && (resource.extension?.toLowerCase() === 'pdf' || resource.contentType?.toLowerCase() === 'application/pdf')) ?? [];
        const resource = resources.find(candidate => candidate.name?.toLowerCase().startsWith(id.toLowerCase())) ?? resources[0];
        if (!resource?.href) {
            throw new DocumentFailure('not-pdf', `No downloadable PDF resource is available for Arm document ${id}.`);
        }
        return { url: new URL(resource.href, response.url), resolvedVersion: metadata.version, versionLabel: metadata.versionLabel };
    }

    private async fetchResponse(url: URL, signal: AbortSignal, accept: string): Promise<Response> {
        for (let redirects = 0; redirects <= 5; redirects++) {
            this.validateUrl(url);
            const response = await fetch(url, { signal, redirect: 'manual', headers: { Accept: accept } });
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                await this.disposeResponse(response);
                const location = response.headers.get('location');
                if (!location) {
                    throw new Error('Document redirect has no location.');
                }
                url = new URL(location, url);
            } else {
                return this.checkResponse(response);
            }
        }
        throw new Error('Document request exceeded five redirects.');
    }

    private validateUrl(url: URL): void {
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            throw new Error('Document downloads require an HTTP or HTTPS URL.');
        }
    }

    private async checkResponse(response: Response): Promise<Response> {
        if (!response.ok) {
            await this.disposeResponse(response);
            const kind = response.status === 401 ? 'login-required' : response.status === 403 ? 'blocked' : 'http';
            throw new DocumentFailure(kind, `Document request failed: HTTP ${response.status} ${response.statusText}`, response.url);
        }
        return response;
    }

    private async disposeResponse(response: Response): Promise<void> {
        const body = response.body as ReadableStream<Uint8Array> | Readable | null;
        if (body instanceof Readable) {
            body.destroy();
        } else {
            await body?.cancel();
        }
    }

    async downloadDocument(url: URL, destination: string, requirePdf: boolean, armDocId?: string,
        options: CsolutionApiV3.DownloadOptions & { signal?: AbortSignal } = {}): Promise<{ resolvedVersion?: string; versionLabel?: string } | void> {
        const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);
        const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
        if (armDocId !== undefined) {
            return this.downloadArmDoc(url, destination, requirePdf, armDocId, signal, options);
        } else {
            await this.downloadOtherDoc(url, destination, requirePdf, signal, options);
        }
    }

    private async downloadArmDoc(url: URL, destination: string, requirePdf: boolean, armDocId: string, signal: AbortSignal, options: CsolutionApiV3.DownloadOptions) {
        // Retry a stalled metadata lookup once, leaving the original deadline in force for the PDF.
        const firstAttempt = AbortSignal.timeout(15_000);
        const { url: resource, resolvedVersion, versionLabel } = await this.getArmPdf(url, armDocId, AbortSignal.any([signal, firstAttempt]))
            .catch(error => {
                if (signal.aborted || !firstAttempt.aborted) {
                    throw error;
                }
                return this.getArmPdf(url, armDocId, signal);
            });
        await mkdir(path.dirname(destination), { recursive: true });
        const temporary = temporarySibling(destination);
        try {
            const response = await this.fetchResponse(resource, signal, requirePdf ? 'application/pdf' : '*/*');
            await this.writeResponse(response, temporary, requirePdf, signal, options);
            signal.throwIfAborted();
            await rename(temporary, destination);
            return { resolvedVersion, versionLabel };
        } finally {
            await rm(temporary, { force: true });
        }
    }

    private async downloadOtherDoc(url: URL, destination: string, requirePdf: boolean, signal: AbortSignal, options: CsolutionApiV3.DownloadOptions): Promise<void> {
        this.validateUrl(url);
        const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'cmsis-doc-'));
        const temporary = path.join(temporaryDirectory, 'document');
        try {
            // Some document hosts reject the default node-fetch User-Agent used by extension hosts.
            const response = await this.checkResponse(await fetch(url, {
                redirect: 'follow', signal, headers: { 'User-Agent': 'Arm CMSIS Solution' },
            }));
            await this.writeResponse(response, temporary, requirePdf, signal, options, 0o600);
            signal.throwIfAborted();
            await mkdir(path.dirname(destination), { recursive: true });
            signal.throwIfAborted();
            const sibling = temporarySibling(destination);
            try {
                await copyFile(temporary, sibling);
                signal.throwIfAborted();
                await rename(sibling, destination);
            } finally {
                await rm(sibling, { force: true });
            }
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    }

    private async writeResponse(response: Response, temporary: string, requirePdf: boolean, signal: AbortSignal, options: CsolutionApiV3.DownloadOptions, mode?: number): Promise<void> {
        if (requirePdf && response.headers.get('content-type')?.includes('text/html')) {
            await this.disposeResponse(response);
            throw new DocumentFailure('html', 'The server returned an HTML page instead of a PDF.', response.url);
        }
        if (!response.body) {
            throw new Error('Document response has no body.');
        }
        const body = response.body instanceof Readable ? response.body : Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
        const output = createWriteStream(temporary, { flags: 'wx', mode });
        try {
            await pipeline(body, chunks => this.fileChunks(chunks, requirePdf, options, response.headers.get('content-length')), output, { signal });
        } finally {
            if (!output.closed) {
                await new Promise<void>(resolve => {
                    output.once('close', resolve);
                    output.destroy();
                });
            }
        }
    }

    private async *fileChunks(chunks: AsyncIterable<Uint8Array>, requirePdf: boolean, options: CsolutionApiV3.DownloadOptions, length: string | null): AsyncGenerator<Uint8Array> {
        const signature = Buffer.from('%PDF-');
        let prefix = Buffer.alloc(0);
        let validated = !requirePdf;
        let size = 0;
        for await (const chunk of chunks) {
            size += chunk.length;
            if (options.maxBytes !== undefined && size > options.maxBytes) {
                throw new DocumentFailure('too-large', `Document exceeds ${options.maxBytes} bytes.`);
            }
            options.onProgress?.(size, length === null ? undefined : Number(length));
            if (validated) {
                yield chunk;
            } else {
                prefix = Buffer.concat([prefix, chunk]);
                if (prefix.length >= signature.length) {
                    if (!prefix.subarray(0, signature.length).equals(signature)) {
                        throw new DocumentFailure('not-pdf', 'Document response is not a PDF.');
                    }
                    validated = true;
                    yield prefix;
                }
            }
        }
        if (size === 0) {
            throw new Error('Document response is empty.');
        }
        if (!validated) {
            throw new DocumentFailure('not-pdf', 'Document response has an incomplete PDF header.');
        }
    }
}
