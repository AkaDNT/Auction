import { fork, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import {
  InvalidListingImageError,
  ListingMediaProcessingUnavailableError,
} from '../../application/listing-media-processing.errors';

export type ProcessedListingImage = {
  detectedContentType: 'image/jpeg' | 'image/png' | 'image/webp';
  width: number;
  height: number;
  processorVersion: string;
  variants: Array<{ name: 'thumbnail' | 'display'; bytes: Buffer; width: number; height: number }>;
};

export { InvalidListingImageError } from '../../application/listing-media-processing.errors';

export class IsolatedSharpImageDecoder {
  private active = false;
  private readonly childPath: string;
  private readonly childArguments: string[];
  private readonly timeoutMs: number;

  constructor(options: { childPath?: string; childArguments?: string[]; timeoutMs?: number } = {}) {
    this.childPath = options.childPath ?? join(__dirname, 'sharp-image-decoder-child.cjs');
    this.childArguments = options.childArguments ?? [];
    this.timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new RangeError('Decoder timeout must be a positive integer.');
    }
  }

  async decode(source: Buffer, signal?: AbortSignal): Promise<ProcessedListingImage> {
    if (!Buffer.isBuffer(source) || source.length === 0 || source.length > 8 * 1024 * 1024) {
      throw new InvalidListingImageError();
    }
    if (signal?.aborted) throw new ListingMediaProcessingUnavailableError();
    if (this.active) throw new ListingMediaProcessingUnavailableError();
    this.active = true;

    try {
      return await this.decodeInChild(source, signal);
    } finally {
      this.active = false;
    }
  }

  private decodeInChild(source: Buffer, signal?: AbortSignal): Promise<ProcessedListingImage> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        const childEnvironment: NodeJS.ProcessEnv = {};
        for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LD_LIBRARY_PATH',
          'DYLD_LIBRARY_PATH', 'NODE_ENV']) {
          const value = process.env[name];
          if (value !== undefined) childEnvironment[name] = value;
        }
        child = fork(this.childPath, this.childArguments, {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          serialization: 'advanced',
          execArgv: [],
          env: childEnvironment,
        });
      } catch {
        reject(new ListingMediaProcessingUnavailableError());
        return;
      }

      let settled = false;
      const finish = (error?: Error, result?: ProcessedListingImage): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abortChild);
        if (error) reject(error);
        else resolve(result!);
      };

      const abortChild = (): void => {
        child.kill('SIGKILL');
        finish(new ListingMediaProcessingUnavailableError());
      };

      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        finish(new ListingMediaProcessingUnavailableError());
      }, this.timeoutMs);
      timeout.unref();
      signal?.addEventListener('abort', abortChild, { once: true });
      if (signal?.aborted) {
        abortChild();
        return;
      }

      child.on('message', (message: unknown) => {
        if (!message || typeof message !== 'object') {
          finish(new ListingMediaProcessingUnavailableError());
          child.kill('SIGKILL');
          return;
        }
        const response = message as Record<string, unknown>;
        if (response.kind === 'INVALID_IMAGE') {
          finish(new InvalidListingImageError());
          child.kill();
          return;
        }
        const result = response.result as ProcessedListingImage | undefined;
        if (response.kind !== 'OK' || !this.isValidResult(result)) {
          finish(new ListingMediaProcessingUnavailableError());
          child.kill('SIGKILL');
          return;
        }
        finish(undefined, result);
      });
      child.once('error', () => finish(new ListingMediaProcessingUnavailableError()));
      child.once('exit', code => {
        if (!settled) finish(new ListingMediaProcessingUnavailableError());
        if (code !== 0 && !settled) child.kill('SIGKILL');
      });

      child.send({ source }, error => {
        if (error) {
          child.kill('SIGKILL');
          finish(new ListingMediaProcessingUnavailableError());
        }
      });
    });
  }

  private isValidResult(result: ProcessedListingImage | undefined): result is ProcessedListingImage {
    return !!result && ['image/jpeg', 'image/png', 'image/webp'].includes(result.detectedContentType) &&
      Number.isInteger(result.width) && result.width > 0 && Number.isInteger(result.height) && result.height > 0 &&
      typeof result.processorVersion === 'string' && result.processorVersion.length > 0 &&
      Array.isArray(result.variants) && result.variants.length === 2 &&
      result.variants.every(variant => (variant.name === 'thumbnail' || variant.name === 'display') &&
        Buffer.isBuffer(variant.bytes) && Number.isInteger(variant.width) && variant.width > 0 &&
        Number.isInteger(variant.height) && variant.height > 0) &&
      result.variants.reduce((total, variant) => total + variant.bytes.length, 0) <= 8 * 1024 * 1024;
  }
}
