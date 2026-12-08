import { DEFAULT_CONVERSATIONS_DIR, formatSkipReport, loadConversationCases, skippedRun } from '../tests/conversations/cases.ts';

function argumentError(message) {
  console.error(message);
  process.exit(1);
}

function readArguments(argv) {
  let model = null;
  let directory = DEFAULT_CONVERSATIONS_DIR;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--') continue;
    if (argument === '--model' || argument.startsWith('--model=')) {
      const value = argument === '--model' ? argv[index + 1] : argument.slice('--model='.length);
      if (argument === '--model') index += 1;
      if (value === undefined || value.length === 0 || value.startsWith('--')) argumentError('missing model name after --model');
      if (value.includes('\n') || value.includes('\r')) argumentError('model name must be one line');
      model = value;
      continue;
    }
    if (argument === '--dir' || argument.startsWith('--dir=')) {
      const value = argument === '--dir' ? argv[index + 1] : argument.slice('--dir='.length);
      if (argument === '--dir') index += 1;
      if (value === undefined || value.length === 0 || value.startsWith('--')) argumentError('missing directory after --dir');
      directory = value;
      continue;
    }
    argumentError(`unknown argument: ${argument}`);
  }
  return { model, directory };
}

const { model, directory } = readArguments(process.argv.slice(2));

try {
  const loaded = loadConversationCases(directory);
  const counts = skippedRun(loaded);
  process.stdout.write(formatSkipReport(counts, model));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
}
