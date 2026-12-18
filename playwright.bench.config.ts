import base from './playwright.config';

export default {
  ...base,
  testDir: './tests/bench',
  testMatch: '**/*.bench.ts',
  timeout: 240_000,
  outputDir: 'test-results-bench',
};
