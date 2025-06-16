import { createWorker } from 'tesseract.js';
import type { Worker } from 'tesseract.js';
import { Image, Region } from '@nut-tree-fork/nut-js';
import { imageToBase64 } from './image-utils.js';
import { logger } from './logger.js';
import { OCRError, TimeoutError } from './errors.js';
import { getOCRWorkerPool, initializeOCRWorkerPool, shutdownOCRWorkerPool, OCRTaskPriority } from './core/ocr-worker-pool.js';

// OCR configuration
export interface OCRConfig {
  minConfidence: number;
  fuzzyMatchThreshold: number;
  relaxedFuzzyThreshold: number;
  cacheEnabled: boolean;
  cacheTTL: number;
  maxCacheSize: number;
  timeoutMs: number;
}

const DEFAULT_OCR_CONFIG: OCRConfig = {
  minConfidence: 50,
  fuzzyMatchThreshold: 0.7,
  relaxedFuzzyThreshold: 0.5,
  cacheEnabled: true,
  cacheTTL: 30000, // 30 seconds
  maxCacheSize: 100,
  timeoutMs: 30000 // 30 seconds
};

let currentConfig: OCRConfig = { ...DEFAULT_OCR_CONFIG };

// OCR result cache
interface OCRCacheEntry {
  timestamp: number;
  result: any;
  hash: string;
}

const ocrCache = new Map<string, OCRCacheEntry>();

/**
 * Calculate a simple hash for caching purposes
 */
function calculateImageHash(base64: string): string {
  let hash = 0;
  for (let i = 0; i < base64.length; i++) {
    const char = base64.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return hash.toString(36);
}

/**
 * Clean expired cache entries
 */
function cleanCache(): void {
  const now = Date.now();
  for (const [key, entry] of ocrCache.entries()) {
    if (now - entry.timestamp > CACHE_TTL) {
      ocrCache.delete(key);
    }
  }
  
  // If cache is still too large, remove oldest entries
  if (ocrCache.size > MAX_CACHE_SIZE) {
    const entries = Array.from(ocrCache.entries()).sort((a, b) => a[1].timestamp - b[1].timestamp);
    const toRemove = entries.slice(0, ocrCache.size - MAX_CACHE_SIZE);
    for (const [key] of toRemove) {
      ocrCache.delete(key);
    }
  }
}

/**
 * Levenshtein distance for fuzzy text matching
 */
function levenshteinDistance(str1: string, str2: string): number {
  const matrix = Array(str2.length + 1).fill(null).map(() => Array(str1.length + 1).fill(null));
  
  for (let i = 0; i <= str1.length; i++) {
    matrix[0][i] = i;
  }
  
  for (let j = 0; j <= str2.length; j++) {
    matrix[j][0] = j;
  }
  
  for (let j = 1; j <= str2.length; j++) {
    for (let i = 1; i <= str1.length; i++) {
      const indicator = str1[i - 1] === str2[j - 1] ? 0 : 1;
      matrix[j][i] = Math.min(
        matrix[j][i - 1] + 1, // deletion
        matrix[j - 1][i] + 1, // insertion
        matrix[j - 1][i - 1] + indicator // substitution
      );
    }
  }
  
  return matrix[str2.length][str1.length];
}

/**
 * Calculate similarity score between two strings (0-1, where 1 is exact match)
 */
function calculateSimilarity(str1: string, str2: string): number {
  const maxLength = Math.max(str1.length, str2.length);
  if (maxLength === 0) return 1.0;
  
  const distance = levenshteinDistance(str1.toLowerCase(), str2.toLowerCase());
  return (maxLength - distance) / maxLength;
}

/**
 * Check if text matches search criteria with fuzzy matching
 */
function isTextMatch(text: string, searchText: string, threshold = 0.8): boolean {
  const normalizedText = text.toLowerCase().trim();
  const normalizedSearch = searchText.toLowerCase().trim();
  
  // Exact match
  if (normalizedText.includes(normalizedSearch)) {
    return true;
  }
  
  // Word boundary matching
  const words = normalizedText.split(/\s+/);
  for (const word of words) {
    if (word.includes(normalizedSearch) || normalizedSearch.includes(word)) {
      return true;
    }
    
    // Fuzzy matching for individual words
    const similarity = calculateSimilarity(word, normalizedSearch);
    if (similarity >= threshold) {
      return true;
    }
  }
  
  // Fuzzy matching for the entire text
  const similarity = calculateSimilarity(normalizedText, normalizedSearch);
  return similarity >= threshold;
}

// Legacy single worker for backward compatibility
let legacyWorker: Worker | null = null;
let useWorkerPool = true;
let isInitialized = false;

/**
 * Initialize OCR with worker pool (recommended) or legacy single worker
 */
export async function initializeOCR(useLegacy = false): Promise<void> {
  // Don't reinitialize if already initialized unless explicitly forced
  if (isInitialized) {
    return;
  }
  
  useWorkerPool = !useLegacy;
  
  if (useWorkerPool) {
    try {
      await initializeOCRWorkerPool();
      logger.info('OCR initialized with worker pool');
    } catch (error) {
      logger.warn('Failed to initialize worker pool, falling back to legacy worker', error as Error);
      useWorkerPool = false;
      await initializeLegacyWorker();
    }
  } else {
    await initializeLegacyWorker();
  }
  
  isInitialized = true;
}

/**
 * Initialize legacy single worker
 */
async function initializeLegacyWorker(): Promise<void> {
  if (!legacyWorker) {
    legacyWorker = await createWorker('eng');
    logger.info('OCR initialized with legacy single worker');
  }
}

/**
 * Terminate OCR resources
 */
export async function terminateOCR(): Promise<void> {
  if (useWorkerPool) {
    await shutdownOCRWorkerPool();
  } else if (legacyWorker) {
    await legacyWorker.terminate();
    legacyWorker = null;
  }
  isInitialized = false;
}

async function performOCRWithCache(base64: string, priority = OCRTaskPriority.NORMAL): Promise<any> {
  // Clean cache periodically
  cleanCache();
  
  // Check cache first
  const hash = calculateImageHash(base64);
  const cacheKey = `ocr_${hash}`;
  const cachedEntry = ocrCache.get(cacheKey);
  
  if (cachedEntry && (Date.now() - cachedEntry.timestamp < CACHE_TTL)) {
    logger.debug('OCR cache hit', { hash });
    return cachedEntry.result;
  }
  
  logger.debug('OCR cache miss, performing recognition', { hash });
  
  let result: any;
  if (useWorkerPool) {
    // Use worker pool for concurrent OCR operations
    const workerPool = getOCRWorkerPool();
    result = await workerPool.recognize(base64, priority, 30000);
  } else {
    // Legacy single worker implementation
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new TimeoutError('OCR recognition', 30000));
      }, 30000);
    });
    
    result = await Promise.race([
      legacyWorker!.recognize(base64),
      timeoutPromise
    ]);
  }
  
  // Cache the result
  ocrCache.set(cacheKey, {
    timestamp: Date.now(),
    result,
    hash
  });
  
  return result;
}

export async function extractTextFromImage(image: Image, region?: Region, priority = OCRTaskPriority.NORMAL): Promise<string> {
  try {
    await initializeOCR();
    
    logger.debug('Converting image to base64 for OCR...');
    const base64 = await imageToBase64(image);
    
    if (!base64) {
      throw new OCRError('Failed to convert image to base64');
    }
    
    logger.debug('Performing OCR text extraction...');
    
    const result = await performOCRWithCache(base64, priority);
    const text = result.data.text;
    
    logger.debug('OCR text extraction completed', { textLength: text.length });
    
    return text.trim();
  } catch (error) {
    if (error instanceof TimeoutError || error instanceof OCRError) {
      throw error;
    }
    throw new OCRError(`Text extraction failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function findTextInImage(image: Image, searchText: string, priority = OCRTaskPriority.NORMAL): Promise<boolean> {
  try {
    logger.debug('Searching for text in image', { searchText });
    
    // Use the enhanced getTextLocations for consistent results with fuzzy matching
    const locations = await getTextLocations(image, searchText, undefined, priority);
    const found = locations.length > 0;
    
    logger.debug('Text search completed', { 
      searchText, 
      found, 
      matchCount: locations.length,
      bestMatch: found ? locations[0].text : null
    });
    
    return found;
  } catch (error) {
    logger.error('Error during text search', error as Error, { searchText });
    return false;
  }
}

export interface TextLocation {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
}

export async function getTextLocations(image: Image, searchText?: string, region?: Region, priority = OCRTaskPriority.NORMAL): Promise<TextLocation[]> {
  try {
    await initializeOCR();
    
    logger.debug('Converting image for text location detection...', { hasSearchText: !!searchText });
    const base64 = await imageToBase64(image);
    
    if (!base64) {
      throw new OCRError('Failed to convert image to base64');
    }
    
    logger.debug('Detecting text locations...');
    
    const result = await performOCRWithCache(base64, priority);
    const data = result.data;
    const allLocations: TextLocation[] = [];
    
    // Extract all text locations with confidence filtering
    const minConfidence = 50; // Configurable confidence threshold
    
    if ('words' in data && Array.isArray(data.words)) {
      for (const word of data.words as any[]) {
        if (word.confidence > minConfidence && word.text && word.text.trim().length > 0) {
          allLocations.push({
            text: word.text.trim(),
            x: word.bbox.x0,
            y: word.bbox.y0,
            width: word.bbox.x1 - word.bbox.x0,
            height: word.bbox.y1 - word.bbox.y0,
            confidence: word.confidence
          });
        }
      }
    }
    
    let filteredLocations = allLocations;
    
    // Filter by search text if provided
    if (searchText && searchText.trim().length > 0) {
      const searchTerm = searchText.trim();
      logger.debug('Filtering locations by search text', { searchTerm, totalLocations: allLocations.length });
      
      filteredLocations = allLocations.filter(location => {
        const matches = isTextMatch(location.text, searchTerm, 0.7); // Lower threshold for more matches
        if (matches) {
          logger.debug('Text match found', { 
            locationText: location.text, 
            searchTerm, 
            confidence: location.confidence 
          });
        }
        return matches;
      });
      
      // If no fuzzy matches found, try with even lower threshold
      if (filteredLocations.length === 0) {
        logger.debug('No matches with standard threshold, trying relaxed matching');
        filteredLocations = allLocations.filter(location => 
          isTextMatch(location.text, searchTerm, 0.5)
        );
      }
      
      // Sort by confidence (descending) and similarity
      filteredLocations.sort((a, b) => {
        const similarityA = calculateSimilarity(a.text, searchTerm);
        const similarityB = calculateSimilarity(b.text, searchTerm);
        
        // Prioritize by similarity first, then confidence
        if (Math.abs(similarityA - similarityB) > 0.1) {
          return similarityB - similarityA;
        }
        return b.confidence - a.confidence;
      });
    } else {
      // No search text, return all locations sorted by confidence
      filteredLocations.sort((a, b) => b.confidence - a.confidence);
    }
    
    logger.debug('Text location detection completed', { 
      totalLocations: allLocations.length,
      filteredLocations: filteredLocations.length,
      searchText: searchText || 'none'
    });
    
    return filteredLocations;
  } catch (error) {
    if (error instanceof TimeoutError || error instanceof OCRError) {
      throw error;
    }
    throw new OCRError(`Failed to get text locations: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Get OCR worker pool metrics (only available when using worker pool)
 */
export function getOCRMetrics() {
  if (!useWorkerPool) {
    return null;
  }
  
  const workerPool = getOCRWorkerPool();
  return workerPool.getMetrics();
}

/**
 * Get detailed worker states (only available when using worker pool)
 */
export function getOCRWorkerStates() {
  if (!useWorkerPool) {
    return null;
  }
  
  const workerPool = getOCRWorkerPool();
  return workerPool.getWorkerStates();
}

/**
 * Check if OCR is using worker pool
 */
export function isUsingWorkerPool(): boolean {
  return useWorkerPool;
}

/**
 * Extract text from multiple images concurrently using worker pool
 * Falls back to sequential processing if using legacy worker
 */
export async function extractTextFromImages(
  images: Image[], 
  priority = OCRTaskPriority.NORMAL
): Promise<string[]> {
  if (!useWorkerPool) {
    // Sequential processing for legacy worker
    const results: string[] = [];
    for (const image of images) {
      const text = await extractTextFromImage(image, undefined, priority);
      results.push(text);
    }
    return results;
  }

  // Concurrent processing with worker pool
  const promises = images.map(image => extractTextFromImage(image, undefined, priority));
  return Promise.all(promises);
}

/**
 * Get text locations from multiple images concurrently using worker pool
 * Falls back to sequential processing if using legacy worker
 */
export async function getTextLocationsFromImages(
  images: Image[],
  priority = OCRTaskPriority.NORMAL
): Promise<TextLocation[][]> {
  if (!useWorkerPool) {
    // Sequential processing for legacy worker
    const results: TextLocation[][] = [];
    for (const image of images) {
      const locations = await getTextLocations(image, undefined, priority);
      results.push(locations);
    }
    return results;
  }

  // Concurrent processing with worker pool
  const promises = images.map(image => getTextLocations(image, undefined, priority));
  return Promise.all(promises);
}

/**
 * Enhanced text search with configurable fuzzy matching
 */
export async function findTextWithOptions(
  image: Image, 
  searchText: string, 
  options: {
    region?: Region;
    priority?: OCRTaskPriority;
    fuzzyThreshold?: number;
    minConfidence?: number;
  } = {}
): Promise<TextLocation[]> {
  const { region, priority = OCRTaskPriority.NORMAL, fuzzyThreshold = 0.7, minConfidence = 50 } = options;
  
  try {
    const locations = await getTextLocations(image, searchText, region, priority);
    
    // Additional filtering by confidence if specified
    return locations.filter(loc => loc.confidence >= minConfidence);
  } catch (error) {
    logger.error('Error in enhanced text search', error as Error, { searchText, options });
    return [];
  }
}

/**
 * Get cache statistics for monitoring
 */
export function getOCRCacheStats() {
  const now = Date.now();
  let validEntries = 0;
  let expiredEntries = 0;
  
  for (const [key, entry] of ocrCache.entries()) {
    if (now - entry.timestamp < CACHE_TTL) {
      validEntries++;
    } else {
      expiredEntries++;
    }
  }
  
  return {
    totalEntries: ocrCache.size,
    validEntries,
    expiredEntries,
    cacheHitRate: validEntries / Math.max(1, ocrCache.size)
  };
}

/**
 * Clear OCR cache manually
 */
export function clearOCRCache(): void {
  ocrCache.clear();
  logger.info('OCR cache cleared');
}

// Re-export worker pool types and enums for convenience
export { OCRTaskPriority, type OCRWorkerPoolConfig, type PoolMetrics, type WorkerState } from './core/ocr-worker-pool.js';