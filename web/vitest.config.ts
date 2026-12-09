import { defineConfig } from 'vitest/config';

export default defineConfig({
  // `__MUXPAD_VERSION__` is a build-time constant from vite.config.ts. Nothing
  // under test rendered it until the build stamp moved into the sidebar foot,
  // and a component that reads an undefined global throws rather than
  // degrading — so the test build gets one too, with a value no release could
  // be mistaken for.
  define: { __MUXPAD_VERSION__: JSON.stringify('0.0.0-test') },
  test: {
    environment: 'jsdom',
  },
});
