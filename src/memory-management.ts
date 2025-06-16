import { logger } from './logger.js';
import { getPerformanceMonitor } from './core/performance-monitor.js';
import { cleanupImageProcessing } from './image-utils.js';
import { shutdownOCRCache } from './ocr-cache.js';
import { shutdownChunkedImageProcessor } from './chunked-image-processor.js';

/**
 * Memory management configuration
 */
export interface MemoryConfig {
  warningThresholdMB: number;
  criticalThresholdMB: number;
  emergencyThresholdMB: number;
  gcIntervalMs: number;
  enableAggressiveCleanup: boolean;
  enablePreventiveGC: boolean;
  memoryCheckIntervalMs: number;
}

/**
 * Memory pressure levels
 */
export enum MemoryPressure {
  LOW = 'low',
  MODERATE = 'moderate',
  HIGH = 'high',
  CRITICAL = 'critical',
  EMERGENCY = 'emergency'
}

/**
 * Memory usage statistics
 */
export interface MemoryStats {
  heapUsedMB: number;
  heapTotalMB: number;
  externalMB: number;
  rssUsedMB: number;
  usage: number; // percentage of heap used
  pressure: MemoryPressure;
  timestamp: number;
}

/**
 * Comprehensive memory management system
 */
export class MemoryManager {
  private static instance: MemoryManager | null = null;
  private config: MemoryConfig;
  private isRunning = false;
  private memoryCheckInterval: NodeJS.Timeout | null = null;
  private gcInterval: NodeJS.Timeout | null = null;
  private lastGCTime = 0;
  private memoryHistory: MemoryStats[] = [];
  private cleanupCallbacks: Array<() => Promise<void> | void> = [];

  private constructor(config: Partial<MemoryConfig> = {}) {
    this.config = {
      warningThresholdMB: 400,
      criticalThresholdMB: 600,
      emergencyThresholdMB: 800,
      gcIntervalMs: 30000, // 30 seconds
      enableAggressiveCleanup: true,
      enablePreventiveGC: true,
      memoryCheckIntervalMs: 5000, // 5 seconds
      ...config
    };

    // Register default cleanup callbacks
    this.registerCleanupCallback(() => cleanupImageProcessing());
    this.registerCleanupCallback(() => shutdownOCRCache());
  }

  /**
   * Get singleton instance
   */
  static getInstance(config?: Partial<MemoryConfig>): MemoryManager {
    if (!MemoryManager.instance) {
      MemoryManager.instance = new MemoryManager(config);
    }
    return MemoryManager.instance;
  }

  /**
   * Start memory monitoring
   */
  start(): void {
    if (this.isRunning) {
      logger.warn('Memory manager is already running');
      return;
    }

    this.isRunning = true;

    // Start memory monitoring
    this.memoryCheckInterval = setInterval(() => {
      this.checkMemoryUsage();
    }, this.config.memoryCheckIntervalMs);

    // Start periodic GC if enabled
    if (this.config.enablePreventiveGC) {
      this.gcInterval = setInterval(() => {
        this.preventiveGarbageCollection();
      }, this.config.gcIntervalMs);
    }

    logger.info('Memory manager started', { config: this.config });
  }

  /**
   * Stop memory monitoring
   */
  stop(): void {
    if (!this.isRunning) {
      return;
    }

    this.isRunning = false;

    if (this.memoryCheckInterval) {
      clearInterval(this.memoryCheckInterval);
      this.memoryCheckInterval = null;
    }

    if (this.gcInterval) {
      clearInterval(this.gcInterval);
      this.gcInterval = null;
    }

    logger.info('Memory manager stopped');
  }

  /**
   * Get current memory statistics
   */
  getMemoryStats(): MemoryStats {
    const memUsage = process.memoryUsage();
    const heapUsedMB = memUsage.heapUsed / 1024 / 1024;
    const heapTotalMB = memUsage.heapTotal / 1024 / 1024;
    const externalMB = memUsage.external / 1024 / 1024;
    const rssUsedMB = memUsage.rss / 1024 / 1024;
    const usage = (heapUsedMB / heapTotalMB) * 100;

    const pressure = this.calculateMemoryPressure(heapUsedMB);

    return {
      heapUsedMB,
      heapTotalMB,
      externalMB,
      rssUsedMB,
      usage,
      pressure,
      timestamp: Date.now()
    };
  }

  /**
   * Calculate memory pressure level
   */
  private calculateMemoryPressure(heapUsedMB: number): MemoryPressure {
    if (heapUsedMB >= this.config.emergencyThresholdMB) {
      return MemoryPressure.EMERGENCY;
    } else if (heapUsedMB >= this.config.criticalThresholdMB) {
      return MemoryPressure.CRITICAL;
    } else if (heapUsedMB >= this.config.warningThresholdMB) {
      return MemoryPressure.HIGH;
    } else if (heapUsedMB >= this.config.warningThresholdMB * 0.7) {
      return MemoryPressure.MODERATE;
    } else {
      return MemoryPressure.LOW;
    }
  }

  /**
   * Check memory usage and respond to pressure
   */
  private async checkMemoryUsage(): Promise<void> {
    const stats = this.getMemoryStats();
    this.memoryHistory.push(stats);

    // Keep only last 100 readings
    if (this.memoryHistory.length > 100) {
      this.memoryHistory = this.memoryHistory.slice(-100);
    }

    // Report to performance monitor
    try {
      const performanceMonitor = getPerformanceMonitor();
      performanceMonitor.recordToolExecution('memory_check', Date.now() - stats.timestamp, true);
    } catch (error) {
      // Performance monitor might not be available
    }

    logger.debug('Memory usage check', {
      heapUsedMB: stats.heapUsedMB.toFixed(1),
      usage: stats.usage.toFixed(1) + '%',
      pressure: stats.pressure
    });

    // Respond to memory pressure
    await this.respondToMemoryPressure(stats);
  }

  /**
   * Respond to memory pressure
   */
  private async respondToMemoryPressure(stats: MemoryStats): Promise<void> {
    switch (stats.pressure) {
      case MemoryPressure.EMERGENCY:
        logger.error('Emergency memory pressure detected!', {
          heapUsedMB: stats.heapUsedMB,
          thresholdMB: this.config.emergencyThresholdMB
        });
        await this.emergencyCleanup();
        break;

      case MemoryPressure.CRITICAL:
        logger.warn('Critical memory pressure detected', {
          heapUsedMB: stats.heapUsedMB,
          thresholdMB: this.config.criticalThresholdMB
        });
        await this.aggressiveCleanup();
        break;

      case MemoryPressure.HIGH:
        logger.warn('High memory pressure detected', {
          heapUsedMB: stats.heapUsedMB,
          thresholdMB: this.config.warningThresholdMB
        });
        await this.standardCleanup();
        break;

      case MemoryPressure.MODERATE:
        // Preventive measures
        if (this.config.enablePreventiveGC && this.shouldRunPreventiveGC()) {\n          await this.forceGarbageCollection('preventive');\n        }\n        break;\n\n      case MemoryPressure.LOW:\n        // All good\n        break;\n    }\n  }\n\n  /**\n   * Emergency cleanup - most aggressive\n   */\n  private async emergencyCleanup(): Promise<void> {\n    logger.warn('Starting emergency memory cleanup');\n    \n    const beforeMem = process.memoryUsage().heapUsed / 1024 / 1024;\n    \n    try {\n      // Run all cleanup callbacks\n      await this.runAllCleanupCallbacks();\n      \n      // Force multiple GC cycles\n      for (let i = 0; i < 3; i++) {\n        await this.forceGarbageCollection('emergency');\n        await new Promise(resolve => setTimeout(resolve, 500));\n      }\n      \n      // Clear memory history to free up space\n      this.memoryHistory = this.memoryHistory.slice(-10);\n      \n      const afterMem = process.memoryUsage().heapUsed / 1024 / 1024;\n      const freedMB = beforeMem - afterMem;\n      \n      logger.info('Emergency cleanup completed', {\n        freedMemoryMB: freedMB.toFixed(1),\n        memoryAfter: afterMem.toFixed(1) + 'MB'\n      });\n    } catch (error) {\n      logger.error('Error during emergency cleanup', error as Error);\n    }\n  }\n\n  /**\n   * Aggressive cleanup\n   */\n  private async aggressiveCleanup(): Promise<void> {\n    if (!this.config.enableAggressiveCleanup) {\n      return;\n    }\n    \n    logger.info('Starting aggressive memory cleanup');\n    \n    const beforeMem = process.memoryUsage().heapUsed / 1024 / 1024;\n    \n    try {\n      // Run cleanup callbacks\n      await this.runAllCleanupCallbacks();\n      \n      // Force GC\n      await this.forceGarbageCollection('aggressive');\n      \n      const afterMem = process.memoryUsage().heapUsed / 1024 / 1024;\n      const freedMB = beforeMem - afterMem;\n      \n      logger.info('Aggressive cleanup completed', {\n        freedMemoryMB: freedMB.toFixed(1),\n        memoryAfter: afterMem.toFixed(1) + 'MB'\n      });\n    } catch (error) {\n      logger.error('Error during aggressive cleanup', error as Error);\n    }\n  }\n\n  /**\n   * Standard cleanup\n   */\n  private async standardCleanup(): Promise<void> {\n    logger.info('Starting standard memory cleanup');\n    \n    try {\n      // Run image processing cleanup\n      cleanupImageProcessing();\n      \n      // Force GC if enough time has passed\n      if (this.shouldRunGC()) {\n        await this.forceGarbageCollection('standard');\n      }\n    } catch (error) {\n      logger.error('Error during standard cleanup', error as Error);\n    }\n  }\n\n  /**\n   * Preventive garbage collection\n   */\n  private async preventiveGarbageCollection(): Promise<void> {\n    if (!this.shouldRunPreventiveGC()) {\n      return;\n    }\n    \n    const stats = this.getMemoryStats();\n    \n    // Only run preventive GC if memory usage is moderate or higher\n    if (stats.pressure === MemoryPressure.MODERATE || stats.pressure === MemoryPressure.HIGH) {\n      await this.forceGarbageCollection('preventive');\n    }\n  }\n\n  /**\n   * Force garbage collection with timing and logging\n   */\n  private async forceGarbageCollection(reason: string): Promise<void> {\n    if (!global.gc) {\n      logger.debug('Garbage collection not available');\n      return;\n    }\n    \n    const now = Date.now();\n    this.lastGCTime = now;\n    \n    const beforeMem = process.memoryUsage();\n    const startTime = Date.now();\n    \n    try {\n      global.gc();\n      \n      const afterMem = process.memoryUsage();\n      const gcTime = Date.now() - startTime;\n      const freedMB = (beforeMem.heapUsed - afterMem.heapUsed) / 1024 / 1024;\n      \n      logger.debug('Garbage collection completed', {\n        reason,\n        freedMemoryMB: freedMB.toFixed(1),\n        gcTimeMs: gcTime,\n        memoryAfter: (afterMem.heapUsed / 1024 / 1024).toFixed(1) + 'MB'\n      });\n    } catch (error) {\n      logger.error('Error during garbage collection', error as Error);\n    }\n  }\n\n  /**\n   * Check if GC should run based on timing\n   */\n  private shouldRunGC(): boolean {\n    const timeSinceLastGC = Date.now() - this.lastGCTime;\n    return timeSinceLastGC > 10000; // At least 10 seconds since last GC\n  }\n\n  /**\n   * Check if preventive GC should run\n   */\n  private shouldRunPreventiveGC(): boolean {\n    const timeSinceLastGC = Date.now() - this.lastGCTime;\n    return timeSinceLastGC > this.config.gcIntervalMs;\n  }\n\n  /**\n   * Register a cleanup callback\n   */\n  registerCleanupCallback(callback: () => Promise<void> | void): void {\n    this.cleanupCallbacks.push(callback);\n  }\n\n  /**\n   * Run all registered cleanup callbacks\n   */\n  private async runAllCleanupCallbacks(): Promise<void> {\n    for (const callback of this.cleanupCallbacks) {\n      try {\n        await callback();\n      } catch (error) {\n        logger.error('Error in cleanup callback', error as Error);\n      }\n    }\n  }\n\n  /**\n   * Get memory trend analysis\n   */\n  getMemoryTrend(): {\n    trend: 'increasing' | 'decreasing' | 'stable';\n    averageUsage: number;\n    peakUsage: number;\n    recentSamples: number;\n  } {\n    if (this.memoryHistory.length < 5) {\n      return {\n        trend: 'stable',\n        averageUsage: 0,\n        peakUsage: 0,\n        recentSamples: this.memoryHistory.length\n      };\n    }\n    \n    const recent = this.memoryHistory.slice(-10);\n    const older = this.memoryHistory.slice(-20, -10);\n    \n    const recentAvg = recent.reduce((sum, stat) => sum + stat.heapUsedMB, 0) / recent.length;\n    const olderAvg = older.length > 0 ? older.reduce((sum, stat) => sum + stat.heapUsedMB, 0) / older.length : recentAvg;\n    \n    const peakUsage = Math.max(...this.memoryHistory.map(stat => stat.heapUsedMB));\n    const averageUsage = this.memoryHistory.reduce((sum, stat) => sum + stat.heapUsedMB, 0) / this.memoryHistory.length;\n    \n    let trend: 'increasing' | 'decreasing' | 'stable' = 'stable';\n    const changePercent = ((recentAvg - olderAvg) / olderAvg) * 100;\n    \n    if (changePercent > 10) {\n      trend = 'increasing';\n    } else if (changePercent < -10) {\n      trend = 'decreasing';\n    }\n    \n    return {\n      trend,\n      averageUsage,\n      peakUsage,\n      recentSamples: this.memoryHistory.length\n    };\n  }\n\n  /**\n   * Check if system is under memory pressure\n   */\n  isUnderMemoryPressure(): boolean {\n    const stats = this.getMemoryStats();\n    return stats.pressure === MemoryPressure.HIGH || \n           stats.pressure === MemoryPressure.CRITICAL || \n           stats.pressure === MemoryPressure.EMERGENCY;\n  }\n\n  /**\n   * Update configuration\n   */\n  updateConfig(config: Partial<MemoryConfig>): void {\n    this.config = { ...this.config, ...config };\n    logger.info('Memory manager configuration updated', this.config);\n  }\n\n  /**\n   * Cleanup and shutdown\n   */\n  shutdown(): void {\n    this.stop();\n    \n    // Run final cleanup\n    this.runAllCleanupCallbacks().catch(error => {\n      logger.error('Error during final cleanup', error as Error);\n    });\n    \n    this.cleanupCallbacks = [];\n    this.memoryHistory = [];\n    \n    MemoryManager.instance = null;\n    \n    logger.info('Memory manager shut down');\n  }\n}\n\n// Global instance management\nlet globalMemoryManager: MemoryManager | null = null;\n\n/**\n * Get the global memory manager instance\n */\nexport function getMemoryManager(config?: Partial<MemoryConfig>): MemoryManager {\n  if (!globalMemoryManager) {\n    globalMemoryManager = MemoryManager.getInstance(config);\n  }\n  return globalMemoryManager;\n}\n\n/**\n * Start global memory management\n */\nexport function startMemoryManagement(config?: Partial<MemoryConfig>): void {\n  const manager = getMemoryManager(config);\n  manager.start();\n}\n\n/**\n * Stop global memory management\n */\nexport function stopMemoryManagement(): void {\n  if (globalMemoryManager) {\n    globalMemoryManager.shutdown();\n    globalMemoryManager = null;\n  }\n}\n\n/**\n * Force immediate memory cleanup\n */\nexport async function forceMemoryCleanup(): Promise<void> {\n  const manager = getMemoryManager();\n  const stats = manager.getMemoryStats();\n  \n  if (manager.isUnderMemoryPressure()) {\n    logger.info('Forcing memory cleanup due to pressure');\n    // This will trigger the appropriate cleanup based on current pressure\n    await manager['respondToMemoryPressure'](stats);\n  } else {\n    logger.info('Forcing standard memory cleanup');\n    await manager['standardCleanup']();\n  }\n}"