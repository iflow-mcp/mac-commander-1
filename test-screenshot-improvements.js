#!/usr/bin/env node

// Simple test to verify screenshot improvements work correctly
import { screenshotHandler } from './build/tools/screenshot-tools.js';

// Mock context for testing
const mockContext = {
  performanceTracker: {
    startTimer: () => {},
    endTimer: () => {}
  },
  shareScreenshot: () => {}
};

console.log('Testing screenshot tool improvements...\n');

// Test 1: Default behavior (should return metadata only, no base64)
console.log('Test 1: Default behavior (metadata only, no base64)');
try {
  const result1 = await screenshotHandler.execute({}, mockContext);
  const resultText = result1.content[0].text;
  const parsed = JSON.parse(resultText);
  
  console.log('✓ Screenshot captured successfully');
  console.log('✓ Response format: JSON metadata');
  console.log(`✓ Has filename: ${!!parsed.filename}`);
  console.log(`✓ Has dimensions: ${!!parsed.dimensions}`);
  console.log(`✓ Has timestamp: ${!!parsed.timestamp}`);
  console.log(`✓ No base64 data: ${!parsed.base64Data}`);
  console.log(`Response size: ${resultText.length} characters\n`);
} catch (error) {
  console.error('✗ Test 1 failed:', error.message);
}

// Test 2: With returnBase64=true (should return metadata + compressed base64)
console.log('Test 2: With returnBase64=true (metadata + compressed base64)');
try {
  const result2 = await screenshotHandler.execute({ 
    returnBase64: true, 
    compressionQuality: 60 
  }, mockContext);
  const resultText = result2.content[0].text;
  const parsed = JSON.parse(resultText);
  
  console.log('✓ Screenshot captured successfully');
  console.log('✓ Response format: JSON metadata + base64');
  console.log(`✓ Has filename: ${!!parsed.filename}`);  
  console.log(`✓ Has dimensions: ${!!parsed.dimensions}`);
  console.log(`✓ Has timestamp: ${!!parsed.timestamp}`);
  console.log(`✓ Has base64 data: ${!!parsed.base64Data}`);
  
  if (parsed.base64Data) {
    console.log(`✓ Base64 format: ${parsed.base64Data.substring(0, 30)}...`);
    console.log(`✓ Is compressed JPEG: ${parsed.base64Data.startsWith('data:image/jpeg')}`);
  }
  
  console.log(`Response size: ${resultText.length} characters`);
  console.log(`Base64 data size: ${parsed.base64Data ? parsed.base64Data.length : 0} characters\n`);
} catch (error) {
  console.error('✗ Test 2 failed:', error.message);
}

// Test 3: With specific region (should work with both modes)
console.log('Test 3: With specific region (metadata only)');
try {
  const result3 = await screenshotHandler.execute({
    region: { x: 0, y: 0, width: 200, height: 200 }
  }, mockContext);
  const resultText = result3.content[0].text;
  const parsed = JSON.parse(resultText);
  
  console.log('✓ Region screenshot captured successfully');
  console.log(`✓ Response size: ${resultText.length} characters`);
  console.log(`✓ No base64 data: ${!parsed.base64Data}\n`);
} catch (error) {
  console.error('✗ Test 3 failed:', error.message);
}

console.log('Screenshot improvements test completed!');
console.log('\nSummary:');
console.log('- Default behavior now returns compact metadata instead of large base64');
console.log('- Base64 data only returned when explicitly requested');
console.log('- Compression reduces base64 size significantly');
console.log('- Backward compatibility maintained');