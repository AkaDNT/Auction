const path = require('node:path');

module.exports = {
  rootDir: path.resolve(__dirname, '../..'),
  roots: ['<rootDir>/apps/worker/src'],
  testRegex: '.*\\.spec\\.ts$',
  moduleNameMapper: {
    '^@repo/backend$': '<rootDir>/packages/backend/src/index.ts',
  },
  transform: {
    '^.+\\.(t|j)s$': [
      'ts-jest',
      { tsconfig: '<rootDir>/packages/backend/tsconfig.test.json' },
    ],
  },
  testEnvironment: 'node',
};
