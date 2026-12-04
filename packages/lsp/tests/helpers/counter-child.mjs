// Child-process worker for the cross-process commit serialization test.
// Runs under Node's native type stripping (Node >= 23.6), so it can import
// the TypeScript source directly without a build step.
import { FileStorage } from '../../src/file-storage.ts';

const [dir, count] = process.argv.slice(2);
const storage = new FileStorage({ dir, onUnlock: () => 'pw' });

for (let i = 0; i < Number(count); i++) {
  for (;;) {
    const current = (await storage.get('counter')) ?? 0;
    try {
      await storage.commit([
        { key: 'counter', value: current + 1, expected: current === 0 ? null : current },
      ]);
      break;
    } catch (error) {
      if (error?.code !== 'CONFLICT') throw error;
    }
  }
}
