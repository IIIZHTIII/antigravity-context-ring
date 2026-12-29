import { getDefaultDataDir } from '../shared/analyzer.js';
import { prepareMultiCompactBundle } from '../shared/multi_compact.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let topicName: string | undefined;
  let syncMemoryAtlas = true;
  let archiveSources = true;
  const sessionIds: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--topic=')) topicName = a.slice('--topic='.length);
    else if (a === '--topic' && argv[i + 1]) topicName = argv[++i];
    else if (a === '--no-atlas') syncMemoryAtlas = false;
    else if (a === '--no-archive') archiveSources = false;
    else if (!a.startsWith('--') && a.trim()) sessionIds.push(a.trim());
  }

  const res = await prepareMultiCompactBundle({
    dataDir: getDefaultDataDir(),
    sessionIds,
    topicName,
    syncMemoryAtlas,
    archiveSources,
  });

  process.stdout.write(JSON.stringify(res, null, 2) + '\n');
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
