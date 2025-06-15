import { z } from 'zod';
import { screen, Region } from '@nut-tree-fork/nut-js';
import { logger } from '../logger.js';
import { ensurePermissions } from '../permissions.js';
import { withRetry } from '../retry.js';
import { ScreenCaptureError, TimeoutError } from '../errors.js';
import { ErrorDetector } from '../error-detection.js';
import { getDiagnosticReport } from '../health-check.js';

// Schema definitions
const WaitToolSchema = z.object({
  milliseconds: z.number().describe("Time to wait in milliseconds"),
});

const GetScreenInfoToolSchema = z.object({});

const CheckForErrorsToolSchema = z.object({
  region: z.object({
    x: z.number().describe("X coordinate of the region"),
    y: z.number().describe("Y coordinate of the region"),
    width: z.number().describe("Width of the region"),
    height: z.number().describe("Height of the region"),
  }).optional().describe("Specific region to check for errors. If not provided, checks entire screen"),
});

const DiagnosticToolSchema = z.object({});

// Initialize error detector
const errorDetector = new ErrorDetector();

/**
 * Wait tool handler
 */
export const wait = {
  name: 'wait',
  description: 'Pause execution for a specified duration in milliseconds to allow time for UI updates, animations, network requests, or application responses. Critical for reliable automation timing - prevents race conditions and ensures UI elements have time to load or respond. Use between actions when applications need time to process (e.g., after clicking a button that triggers loading, before taking a screenshot of updated content, or while waiting for dialogs to appear). Typical values: 500-1000ms for UI updates, 2000-5000ms for network operations. Essential tool for stable, reliable automation workflows.',
  inputSchema: WaitToolSchema,
  
  async execute(args, context) {
    const startTime = Date.now();
    
    // Use setTimeout in a Promise for precise timing
    await new Promise(resolve => setTimeout(resolve, args.milliseconds));
    
    const actualDuration = Date.now() - startTime;
    logger.info(`Waited for ${actualDuration}ms (requested: ${args.milliseconds}ms)`);
    
    return {
      content: [{
        type: "text",
        text: `Waited for ${args.milliseconds}ms`,
      }],
    };
  }
};

/**
 * Get screen info tool handler
 */
export const get_screen_info = {
  name: 'get_screen_info',
  description: 'Retrieve essential screen dimension information including total width and height in pixels. Critical for coordinate validation before performing clicks, mouse movements, or defining screenshot regions. Returns JSON with screen width and height properties. Use this as the first step in automation workflows to understand the display boundaries and ensure all coordinates stay within valid ranges. Essential for responsive automation that works across different screen sizes and resolutions. No parameters required - works on primary display.',
  inputSchema: GetScreenInfoToolSchema,
  
  async execute(args, context) {
    context.performanceTracker.startTimer('get_screen_info');
    
    try {
      const screenWidth = await screen.width();
      const screenHeight = await screen.height();
      
      logger.info('Retrieved screen info', { width: screenWidth, height: screenHeight });
      
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            width: screenWidth,
            height: screenHeight,
          }, null, 2),
        }],
      };
    } catch (error) {
      logger.error('Failed to get screen info', error);
      throw new ScreenCaptureError(`Failed to get screen info: ${error}`);
    } finally {
      context.performanceTracker.endTimer('get_screen_info');
    }
  }
};

/**
 * Check for errors tool handler
 */
export const check_for_errors = {
  name: 'check_for_errors',
  description: 'Intelligent visual error detection system that scans the screen for common error patterns including red notification badges, error dialog boxes, crash messages, warning symbols, and failure indicators. Uses advanced pattern recognition to identify UI elements that typically signal problems or require user attention. Can scan entire screen or specific regions. Essential for automation reliability - use after critical operations to ensure they completed successfully. Returns detailed information about detected errors including their type and location. Helps prevent cascading failures in automation workflows by catching issues early. Requires screen recording permission on macOS.',
  inputSchema: CheckForErrorsToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ screenRecording: true });
    
    let checkRegion = undefined;
    if (args.region) {
      checkRegion = new Region(
        args.region.x,
        args.region.y,
        args.region.width,
        args.region.height
      );
    }
    
    const errors = await withRetry(
      async () => {
        context.performanceTracker.startTimer('check_errors');
        try {
          return await errorDetector.detectErrors(checkRegion);
        } finally {
          context.performanceTracker.endTimer('check_errors');
        }
      },
      'check_for_errors',
      { maxAttempts: 2, delayMs: 1000 }
    );
    
    logger.info('Error check completed', { 
      errorsFound: errors.length,
      region: args.region 
    });
    
    if (errors.length === 0) {
      return {
        content: [{
          type: "text",
          text: "No errors detected on screen",
        }],
      };
    } else {
      return {
        content: [{
          type: "text",
          text: `Detected ${errors.length} potential error(s):\n${errors.map(e => `- ${e.pattern.name}: ${e.pattern.description}`).join("\n")}`,
        }],
      };
    }
  },
  
  async validatePermissions() {
    await ensurePermissions({ screenRecording: true });
  }
};

/**
 * Diagnostic tool handler
 */
export const diagnostic = {
  name: 'diagnostic',
  description: 'Run a comprehensive system health check and get detailed diagnostic information about the MCP server. This tool provides essential system status including permissions (screen recording, accessibility), dependencies, and performance metrics. Use this first when troubleshooting issues or before starting automation workflows to ensure all required permissions and components are properly configured. Returns detailed JSON report with system status, warnings, and recommendations.',
  inputSchema: DiagnosticToolSchema,
  
  async execute(args, context) {
    context.performanceTracker.startTimer('diagnostic');
    
    try {
      const report = await getDiagnosticReport();
      
      logger.info('Diagnostic report generated', { 
        status: report.healthCheck.status,
        errorCount: report.healthCheck.errors.length,
        warningCount: report.healthCheck.warnings.length 
      });
      
      return {
        content: [{
          type: "text",
          text: JSON.stringify(report, null, 2),
        }],
      };
    } catch (error) {
      logger.error('Failed to generate diagnostic report', error);
      throw error;
    } finally {
      context.performanceTracker.endTimer('diagnostic');
    }
  }
};

// Export all handlers in the expected format
export const utilityToolHandlers = [
  wait,
  get_screen_info,
  check_for_errors,
  diagnostic
];