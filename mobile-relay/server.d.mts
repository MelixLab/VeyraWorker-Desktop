import type { Server } from 'node:http';
export function createRelay(options: { readToken: string; publishToken: string; controlToken?: string; dataDir: string; heartbeatMs?: number }): Server;
export const MAX_IMAGE_BYTES: number;
export const MAX_IMAGES: number;
export const PNG_PREFIX: string;
export function safeRaster(url: unknown): boolean;
