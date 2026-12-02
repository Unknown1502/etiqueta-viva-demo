import { Blob as NodeBlob } from 'node:buffer';
import 'fake-indexeddb/auto';
import { cleanup } from '@testing-library/preact';
import { afterEach } from 'vitest';

Object.defineProperty(globalThis, 'Blob', { configurable: true, value: NodeBlob });

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.location.hash = '#/';
});
