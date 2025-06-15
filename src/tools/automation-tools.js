import { z } from 'zod';
import { mouse, keyboard, Key, Button, Point, screen } from '@nut-tree-fork/nut-js';
import { join } from 'path';
import { logger } from '../logger.js';
import { ensurePermissions } from '../permissions.js';
import { withRetry } from '../retry.js';
import { AutomationError } from '../errors.js';
import { saveImage } from '../image-utils.js';
import { TEMP_SCREENSHOTS_FOLDER, generateScreenshotFilename } from '../screenshot-utils.js';

// Schema definitions
const ClickToolSchema = z.object({
  x: z.number().describe("X coordinate to click"),
  y: z.number().describe("Y coordinate to click"),
  button: z.enum(["left", "right", "middle"]).default("left").describe("Mouse button to use"),
  doubleClick: z.boolean().default(false).describe("Whether to double-click"),
  verify: z.boolean().default(false).describe("Take a screenshot after clicking to verify the action"),
});

const TypeTextToolSchema = z.object({
  text: z.string().describe("Text to type"),
  delay: z.number().default(50).describe("Delay between keystrokes in milliseconds"),
});

const KeyPressToolSchema = z.object({
  key: z.string().describe("Key or key combination to press (e.g., 'enter', 'cmd+a', 'ctrl+shift+tab')"),
});

const MouseMoveToolSchema = z.object({
  x: z.number().describe("X coordinate to move to"),
  y: z.number().describe("Y coordinate to move to"),
});

const DragDropToolSchema = z.object({
  startX: z.number().describe("Starting X coordinate"),
  startY: z.number().describe("Starting Y coordinate"),
  endX: z.number().describe("Ending X coordinate"),
  endY: z.number().describe("Ending Y coordinate"),
  button: z.enum(["left", "right", "middle"]).default("left").describe("Mouse button to use for dragging"),
});

const ScrollToolSchema = z.object({
  direction: z.enum(["up", "down", "left", "right"]).describe("Direction to scroll"),
  amount: z.number().default(5).describe("Number of scroll units"),
  x: z.number().optional().describe("X coordinate to scroll at (default: current mouse position)"),
  y: z.number().optional().describe("Y coordinate to scroll at (default: current mouse position)"),
});

const HoverToolSchema = z.object({
  x: z.number().describe("X coordinate to hover at"),
  y: z.number().describe("Y coordinate to hover at"),
  duration: z.number().default(1000).describe("How long to hover in milliseconds"),
});

const RightClickToolSchema = z.object({
  x: z.number().describe("X coordinate to right-click"),
  y: z.number().describe("Y coordinate to right-click"),
});

const ClickHoldToolSchema = z.object({
  x: z.number().describe("X coordinate to click and hold"),
  y: z.number().describe("Y coordinate to click and hold"),
  duration: z.number().default(1000).describe("How long to hold the click in milliseconds"),
  button: z.enum(["left", "right", "middle"]).default("left").describe("Mouse button to use"),
});

const KeyHoldToolSchema = z.object({
  key: z.string().describe("Key to hold down"),
  duration: z.number().default(1000).describe("How long to hold the key in milliseconds"),
});

const TypeWithDelayToolSchema = z.object({
  text: z.string().describe("Text to type"),
  minDelay: z.number().default(50).describe("Minimum delay between keystrokes in milliseconds"),
  maxDelay: z.number().default(150).describe("Maximum delay between keystrokes in milliseconds"),
});

// Helper function to convert button string to Button enum
function getMouseButton(button) {
  switch (button) {
    case "right":
      return Button.RIGHT;
    case "middle":
      return Button.MIDDLE;
    default:
      return Button.LEFT;
  }
}

// Helper function to convert string to Key enum
function stringToKey(keyStr) {
  const keyMap = {
    'a': Key.A, 'b': Key.B, 'c': Key.C, 'd': Key.D, 'e': Key.E, 'f': Key.F,
    'g': Key.G, 'h': Key.H, 'i': Key.I, 'j': Key.J, 'k': Key.K, 'l': Key.L,
    'm': Key.M, 'n': Key.N, 'o': Key.O, 'p': Key.P, 'q': Key.Q, 'r': Key.R,
    's': Key.S, 't': Key.T, 'u': Key.U, 'v': Key.V, 'w': Key.W, 'x': Key.X,
    'y': Key.Y, 'z': Key.Z,
    '0': Key.Num0, '1': Key.Num1, '2': Key.Num2, '3': Key.Num3, '4': Key.Num4,
    '5': Key.Num5, '6': Key.Num6, '7': Key.Num7, '8': Key.Num8, '9': Key.Num9,
    '-': Key.Minus, '=': Key.Equal, '[': Key.LeftBracket, ']': Key.RightBracket,
    '\\': Key.Backslash, ';': Key.Semicolon, "'": Key.Quote, ',': Key.Comma,
    '.': Key.Period, '/': Key.Slash, '`': Key.Grave
  };
  
  return keyMap[keyStr.toLowerCase()];
}

// Helper function to parse key combinations
async function pressKeys(keyString) {
  const keys = keyString.toLowerCase().split("+");
  const modifiers = [];
  let mainKey = undefined;

  for (const key of keys) {
    const trimmedKey = key.trim();
    switch (trimmedKey) {
      case "cmd":
      case "command":
        modifiers.push(Key.LeftCmd);
        break;
      case "ctrl":
      case "control":
        modifiers.push(Key.LeftControl);
        break;
      case "alt":
      case "option":
        modifiers.push(Key.LeftAlt);
        break;
      case "shift":
        modifiers.push(Key.LeftShift);
        break;
      case "enter":
      case "return":
        mainKey = Key.Enter;
        break;
      case "escape":
      case "esc":
        mainKey = Key.Escape;
        break;
      case "tab":
        mainKey = Key.Tab;
        break;
      case "space":
        mainKey = Key.Space;
        break;
      case "delete":
      case "backspace":
        mainKey = Key.Backspace;
        break;
      case "up":
        mainKey = Key.Up;
        break;
      case "down":
        mainKey = Key.Down;
        break;
      case "left":
        mainKey = Key.Left;
        break;
      case "right":
        mainKey = Key.Right;
        break;
      case "home":
        mainKey = Key.Home;
        break;
      case "end":
        mainKey = Key.End;
        break;
      case "pageup":
        mainKey = Key.PageUp;
        break;
      case "pagedown":
        mainKey = Key.PageDown;
        break;
      case "insert":
        mainKey = Key.Insert;
        break;
      default:
        // Try to convert string to Key enum
        const convertedKey = stringToKey(trimmedKey);
        if (convertedKey) {
          mainKey = convertedKey;
        } else {
          // For special characters or unsupported keys, log a warning
          logger.warn(`Unsupported key "${trimmedKey}" in combination "${keyString}"`);
        }
    }
  }

  if (!mainKey) {
    throw new Error(`Invalid key combination: ${keyString}`);
  }

  try {
    if (modifiers.length > 0) {
      // Press modifiers first, then main key, then release in reverse order
      await keyboard.pressKey(...modifiers);
      await keyboard.pressKey(mainKey);
      await keyboard.releaseKey(mainKey);
      await keyboard.releaseKey(...modifiers);
    } else {
      // Single key press
      await keyboard.pressKey(mainKey);
      await keyboard.releaseKey(mainKey);
    }
  } catch (error) {
    throw new Error(`Failed to press keys "${keyString}": ${error}`);
  }
}

// Helper function to hold a single key
async function holdKey(keyString) {
  const key = await parseSingleKey(keyString);
  if (!key) {
    throw new Error(`Invalid key: ${keyString}`);
  }
  return key;
}

// Helper function to parse a single key
async function parseSingleKey(keyString) {
  const trimmedKey = keyString.trim().toLowerCase();
  
  // Check special keys first
  const specialKeys = {
    "cmd": Key.LeftCmd,
    "command": Key.LeftCmd,
    "ctrl": Key.LeftControl,
    "control": Key.LeftControl,
    "alt": Key.LeftAlt,
    "option": Key.LeftAlt,
    "shift": Key.LeftShift,
    "enter": Key.Enter,
    "return": Key.Enter,
    "escape": Key.Escape,
    "esc": Key.Escape,
    "tab": Key.Tab,
    "space": Key.Space,
    "delete": Key.Backspace,
    "backspace": Key.Backspace,
    "up": Key.Up,
    "down": Key.Down,
    "left": Key.Left,
    "right": Key.Right,
    "home": Key.Home,
    "end": Key.End,
    "pageup": Key.PageUp,
    "pagedown": Key.PageDown,
    "insert": Key.Insert
  };
  
  if (specialKeys[trimmedKey]) {
    return specialKeys[trimmedKey];
  }
  
  // Try regular key mapping
  return stringToKey(trimmedKey);
}

/**
 * Click tool handler
 */
export const click = {
  name: 'click',
  description: 'Click at specific screen coordinates with configurable mouse button and optional double-click. Essential for UI interaction and automation. Supports left/right/middle mouse buttons. Can optionally take a verification screenshot after clicking to confirm the action was successful. Use with coordinates obtained from find_text, find_window, or get_window_info tools. Small delay added after clicking to ensure UI responds. Requires accessibility permission on macOS.',
  inputSchema: ClickToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    const button = getMouseButton(args.button);
    
    await withRetry(
      async () => {
        context.performanceTracker.startTimer('click');
        try {
          await mouse.setPosition(new Point(args.x, args.y));
          
          if (args.doubleClick) {
            await mouse.doubleClick(button);
          } else {
            await mouse.click(button);
          }
        } catch (error) {
          throw new AutomationError(
            `Failed to click: ${error}`,
            'click',
            { x: args.x, y: args.y, button: args.button }
          );
        } finally {
          context.performanceTracker.endTimer('click');
        }
      },
      'click',
      { maxAttempts: 2, delayMs: 500 }
    );
    
    // Add small delay to ensure UI responds
    await new Promise(resolve => setTimeout(resolve, 100));
    
    logger.info(`Clicked at (${args.x}, ${args.y})`, { button: args.button, doubleClick: args.doubleClick });
    
    // Take verification screenshot if requested
    let verificationScreenshot = undefined;
    if (args.verify) {
      try {
        const screenshot = await screen.grab();
        const filename = generateScreenshotFilename('click-verify');
        const filepath = join(TEMP_SCREENSHOTS_FOLDER, filename);
        await saveImage(screenshot, filepath);
        verificationScreenshot = filename;
      } catch (error) {
        logger.warn('Failed to take verification screenshot', error);
      }
    }
    
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          action: "click",
          coordinates: { x: args.x, y: args.y },
          button: args.button,
          doubleClick: args.doubleClick,
          message: `Clicked at (${args.x}, ${args.y}) with ${args.button} button${args.doubleClick ? " (double-click)" : ""}`,
          verificationScreenshot
        }, null, 2),
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

/**
 * Type text tool handler
 */
export const type_text = {
  name: 'type_text',
  description: 'Type text at the current cursor position with configurable typing speed. Essential for form filling, text input, and automated data entry. Simulates realistic human typing with customizable delays between keystrokes. Use after focusing on the target input field with click or focus_window. Handles all standard characters and maintains consistent timing. Small delay added after typing to ensure text is processed. Requires accessibility permission on macOS.',
  inputSchema: TypeTextToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    keyboard.config.autoDelayMs = args.delay || 50;
    
    await withRetry(
      async () => {
        context.performanceTracker.startTimer('type_text');
        try {
          await keyboard.type(args.text);
        } catch (error) {
          throw new AutomationError(
            `Failed to type text: ${error}`,
            'type_text',
            { textLength: args.text.length }
          );
        } finally {
          context.performanceTracker.endTimer('type_text');
        }
      },
      'type_text',
      { maxAttempts: 2, delayMs: 500 }
    );
    
    // Add small delay to ensure text is processed
    await new Promise(resolve => setTimeout(resolve, 50));
    
    logger.info('Text typed successfully', { length: args.text.length });
    
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          action: "type_text",
          text: args.text,
          characterCount: args.text.length,
          estimatedDuration: args.text.length * (args.delay || 50),
          message: `Successfully typed ${args.text.length} characters`
        }, null, 2),
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

/**
 * Mouse move tool handler
 */
export const mouse_move = {
  name: 'mouse_move',
  description: 'Move the mouse cursor to specific coordinates without clicking. Useful for hovering over elements, positioning before complex operations, or triggering hover states. Use before drag operations or when precise cursor positioning is needed. Can be combined with hover for timed hover effects. Requires accessibility permission on macOS.',
  inputSchema: MouseMoveToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    await withRetry(
      async () => {
        context.performanceTracker.startTimer('mouse_move');
        try {
          await mouse.setPosition(new Point(args.x, args.y));
        } catch (error) {
          throw new AutomationError(
            `Failed to move mouse: ${error}`,
            'mouse_move',
            { x: args.x, y: args.y }
          );
        } finally {
          context.performanceTracker.endTimer('mouse_move');
        }
      },
      'mouse_move',
      { maxAttempts: 2, delayMs: 500 }
    );
    
    logger.info(`Mouse moved to (${args.x}, ${args.y})`);
    
    return {
      content: [{
        type: "text",
        text: `Moved mouse to (${args.x}, ${args.y})`,
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

/**
 * Key press tool handler
 */
export const key_press = {
  name: 'key_press',
  description: 'Press a key or key combination (keyboard shortcuts). Supports single keys and complex combinations with modifiers (cmd, ctrl, alt, shift). Essential for triggering keyboard shortcuts, navigating applications, and controlling system functions. Examples: "cmd+a" (select all), "ctrl+shift+tab" (previous tab), "escape" (cancel), "enter" (confirm). Handles proper key press/release sequencing for reliable shortcut execution. Small delay added after key press to ensure registration. Requires accessibility permission on macOS.',
  inputSchema: KeyPressToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    await withRetry(
      async () => {
        context.performanceTracker.startTimer('key_press');
        try {
          await pressKeys(args.key);
        } catch (error) {
          throw new AutomationError(
            `Failed to press key(s): ${error}`,
            'key_press',
            { key: args.key }
          );
        } finally {
          context.performanceTracker.endTimer('key_press');
        }
      },
      'key_press',
      { maxAttempts: 2, delayMs: 500 }
    );
    
    // Add delay for key combinations to register
    await new Promise(resolve => setTimeout(resolve, 150));
    
    logger.info('Key(s) pressed', { key: args.key });
    
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          action: "key_press",
          keys: args.key,
          message: `Successfully pressed: ${args.key}`
        }, null, 2),
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

/**
 * Drag and drop tool handler
 */
export const drag_drop = {
  name: 'drag_drop',
  description: 'Drag from one point to another using mouse button hold. Essential for drag-and-drop operations, selecting text regions, resizing windows, or moving UI elements. Performs smooth mouse movement from start to end coordinates while holding the specified mouse button. Commonly used for file management, UI arrangement, and selection operations. Requires accessibility permission on macOS.',
  inputSchema: DragDropToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    const button = getMouseButton(args.button);
    
    await withRetry(
      async () => {
        context.performanceTracker.startTimer('drag_drop');
        try {
          // Move to start position
          await mouse.setPosition(new Point(args.startX, args.startY));
          await new Promise(resolve => setTimeout(resolve, 100));
          
          // Press and hold button
          await mouse.pressButton(button);
          await new Promise(resolve => setTimeout(resolve, 100));
          
          // Move to end position
          await mouse.setPosition(new Point(args.endX, args.endY));
          await new Promise(resolve => setTimeout(resolve, 100));
          
          // Release button
          await mouse.releaseButton(button);
        } catch (error) {
          throw new AutomationError(
            `Failed to drag and drop: ${error}`,
            'drag_drop',
            { start: { x: args.startX, y: args.startY }, end: { x: args.endX, y: args.endY } }
          );
        } finally {
          context.performanceTracker.endTimer('drag_drop');
        }
      },
      'drag_drop',
      { maxAttempts: 2, delayMs: 500 }
    );
    
    logger.info(`Dragged from (${args.startX}, ${args.startY}) to (${args.endX}, ${args.endY})`);
    
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          action: "drag_drop",
          start: { x: args.startX, y: args.startY },
          end: { x: args.endX, y: args.endY },
          button: args.button,
          message: `Dragged from (${args.startX}, ${args.startY}) to (${args.endX}, ${args.endY})`
        }, null, 2),
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

/**
 * Scroll tool handler
 */
export const scroll = {
  name: 'scroll',
  description: 'Scroll in any direction within the current window or a specific region. Essential for navigating long documents, lists, or web pages. Supports both mouse wheel scrolling and trackpad-style scrolling. Use this to bring off-screen content into view before interacting with it.',
  inputSchema: ScrollToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    // Move to position if specified
    if (args.x !== undefined && args.y !== undefined) {
      await mouse.setPosition(new Point(args.x, args.y));
    }
    
    context.performanceTracker.startTimer('scroll');
    try {
      const scrollAmount = args.amount;
      
      if (args.direction === "up") {
        await mouse.scrollUp(scrollAmount);
      } else if (args.direction === "down") {
        await mouse.scrollDown(scrollAmount);
      } else if (args.direction === "left") {
        await mouse.scrollLeft(scrollAmount);
      } else if (args.direction === "right") {
        await mouse.scrollRight(scrollAmount);
      }
      
      // Small delay to let scroll complete
      await new Promise(resolve => setTimeout(resolve, 100));
      
    } catch (error) {
      throw new AutomationError(
        `Failed to scroll: ${error}`,
        'scroll',
        { direction: args.direction, amount: args.amount }
      );
    } finally {
      context.performanceTracker.endTimer('scroll');
    }
    
    logger.info('Scrolled successfully', { direction: args.direction, amount: args.amount });
    
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          action: "scroll",
          direction: args.direction,
          amount: args.amount,
          position: args.x !== undefined && args.y !== undefined ? { x: args.x, y: args.y } : "current",
          message: `Scrolled ${args.direction} by ${args.amount} units`
        }, null, 2),
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

/**
 * Hover tool handler
 */
export const hover = {
  name: 'hover',
  description: 'Hover the mouse over specific coordinates for a duration. Useful for triggering tooltips, dropdown menus, or hover states in UI elements. The mouse will remain at the specified position for the given duration before returning control.',
  inputSchema: HoverToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    await withRetry(
      async () => {
        context.performanceTracker.startTimer('hover');
        try {
          await mouse.setPosition(new Point(args.x, args.y));
          await new Promise(resolve => setTimeout(resolve, args.duration));
        } catch (error) {
          throw new AutomationError(
            `Failed to hover: ${error}`,
            'hover',
            { x: args.x, y: args.y, duration: args.duration }
          );
        } finally {
          context.performanceTracker.endTimer('hover');
        }
      },
      'hover',
      { maxAttempts: 2, delayMs: 500 }
    );
    
    logger.info(`Hovered at (${args.x}, ${args.y}) for ${args.duration}ms`);
    
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          action: "hover",
          position: { x: args.x, y: args.y },
          duration: args.duration,
          message: `Hovered at (${args.x}, ${args.y}) for ${args.duration}ms`
        }, null, 2),
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

/**
 * Right-click tool handler
 */
export const right_click = {
  name: 'right_click',
  description: 'Right-click at specific coordinates to open context menus. Equivalent to click with button="right" but more intuitive. Use this for accessing context menus, additional options, or right-click specific functionality in applications.',
  inputSchema: RightClickToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    await withRetry(
      async () => {
        context.performanceTracker.startTimer('right_click');
        try {
          await mouse.setPosition(new Point(args.x, args.y));
          await mouse.click(Button.RIGHT);
        } catch (error) {
          throw new AutomationError(
            `Failed to right-click: ${error}`,
            'right_click',
            { x: args.x, y: args.y }
          );
        } finally {
          context.performanceTracker.endTimer('right_click');
        }
      },
      'right_click',
      { maxAttempts: 2, delayMs: 500 }
    );
    
    // Add small delay to ensure context menu appears
    await new Promise(resolve => setTimeout(resolve, 150));
    
    logger.info(`Right-clicked at (${args.x}, ${args.y})`);
    
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          action: "right_click",
          position: { x: args.x, y: args.y },
          message: `Right-clicked at (${args.x}, ${args.y})`
        }, null, 2),
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

/**
 * Click and hold tool handler
 */
export const click_hold = {
  name: 'click_hold',
  description: 'Click and hold at specific coordinates for a duration. Useful for long-press actions, activating special menus, or initiating drag operations. The mouse button will be held down at the specified position for the given duration before being released.',
  inputSchema: ClickHoldToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    const button = getMouseButton(args.button);
    
    await withRetry(
      async () => {
        context.performanceTracker.startTimer('click_hold');
        try {
          await mouse.setPosition(new Point(args.x, args.y));
          await mouse.pressButton(button);
          await new Promise(resolve => setTimeout(resolve, args.duration));
          await mouse.releaseButton(button);
        } catch (error) {
          throw new AutomationError(
            `Failed to click and hold: ${error}`,
            'click_hold',
            { x: args.x, y: args.y, duration: args.duration, button: args.button }
          );
        } finally {
          context.performanceTracker.endTimer('click_hold');
        }
      },
      'click_hold',
      { maxAttempts: 2, delayMs: 500 }
    );
    
    logger.info(`Click-held at (${args.x}, ${args.y}) for ${args.duration}ms`);
    
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          action: "click_hold",
          position: { x: args.x, y: args.y },
          duration: args.duration,
          button: args.button,
          message: `Click-held at (${args.x}, ${args.y}) for ${args.duration}ms with ${args.button} button`
        }, null, 2),
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

/**
 * Key hold tool handler
 */
export const key_hold = {
  name: 'key_hold',
  description: 'Hold down a key for a specified duration. Useful for continuous key press actions, gaming controls, or special input methods. The key will be pressed and held for the given duration before being released.',
  inputSchema: KeyHoldToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    await withRetry(
      async () => {
        context.performanceTracker.startTimer('key_hold');
        try {
          const key = await holdKey(args.key);
          await keyboard.pressKey(key);
          await new Promise(resolve => setTimeout(resolve, args.duration));
          await keyboard.releaseKey(key);
        } catch (error) {
          throw new AutomationError(
            `Failed to hold key: ${error}`,
            'key_hold',
            { key: args.key, duration: args.duration }
          );
        } finally {
          context.performanceTracker.endTimer('key_hold');
        }
      },
      'key_hold',
      { maxAttempts: 2, delayMs: 500 }
    );
    
    logger.info(`Key "${args.key}" held for ${args.duration}ms`);
    
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          action: "key_hold",
          key: args.key,
          duration: args.duration,
          message: `Key "${args.key}" held for ${args.duration}ms`
        }, null, 2),
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

/**
 * Type with random delay tool handler
 */
export const type_with_delay = {
  name: 'type_with_delay',
  description: 'Type text with random delays between keystrokes to simulate more natural human typing. Useful for bypassing automation detection or creating more realistic typing patterns. Delays are randomized between minDelay and maxDelay for each keystroke.',
  inputSchema: TypeWithDelayToolSchema,
  
  async execute(args, context) {
    await ensurePermissions({ accessibility: true });
    
    await withRetry(
      async () => {
        context.performanceTracker.startTimer('type_with_delay');
        try {
          // Save original delay setting
          const originalDelay = keyboard.config.autoDelayMs;
          
          // Type each character with random delay
          for (const char of args.text) {
            const randomDelay = Math.floor(Math.random() * (args.maxDelay - args.minDelay + 1)) + args.minDelay;
            keyboard.config.autoDelayMs = randomDelay;
            await keyboard.type(char);
          }
          
          // Restore original delay
          keyboard.config.autoDelayMs = originalDelay;
        } catch (error) {
          throw new AutomationError(
            `Failed to type text with delay: ${error}`,
            'type_with_delay',
            { textLength: args.text.length }
          );
        } finally {
          context.performanceTracker.endTimer('type_with_delay');
        }
      },
      'type_with_delay',
      { maxAttempts: 2, delayMs: 500 }
    );
    
    // Add small delay to ensure text is processed
    await new Promise(resolve => setTimeout(resolve, 50));
    
    const avgDelay = (args.minDelay + args.maxDelay) / 2;
    const estimatedDuration = args.text.length * avgDelay;
    
    logger.info('Text typed with variable delay', { 
      length: args.text.length, 
      minDelay: args.minDelay, 
      maxDelay: args.maxDelay 
    });
    
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          action: "type_with_delay",
          text: args.text,
          characterCount: args.text.length,
          delayRange: { min: args.minDelay, max: args.maxDelay },
          estimatedDuration,
          message: `Successfully typed ${args.text.length} characters with ${args.minDelay}-${args.maxDelay}ms random delays`
        }, null, 2),
      }],
    };
  },
  
  async validatePermissions() {
    await ensurePermissions({ accessibility: true });
  }
};

// Export all handlers in the expected format
export const automationToolHandlers = [
  click,
  type_text,
  mouse_move,
  key_press,
  drag_drop,
  scroll,
  hover,
  right_click,
  click_hold,
  key_hold,
  type_with_delay
];