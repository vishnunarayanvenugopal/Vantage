// Lists text patterns and fixed replies on the chat path.
// Safety limits (sizes, confirmation, owner checks) are not counted.
import { readFileSync } from 'node:fs';

const files = [
  ['apps/health-web/src/conversation-runtime.ts', 'runs when the model is down'],
  ['apps/health-web/public/personal-compose.js', 'browser, before the server'],
  ['apps/health-web/src/tracker-rules.ts', 'tracker drafts when the model is down'],
  ['apps/health-web/src/composer-agent.ts', 'chart planner'],
  ['apps/health-web/src/food-resolve.ts', 'food names and units'],
  ['apps/health-web/public/personal-food.js', 'browser food drafts'],
  ['apps/health-web/public/personal-conversation-data.js', 'browser journal phrases']
];

let patterns = 0;
let replies = 0;
for (const [file, note] of files) {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { continue; }
  const patternCount = (text.match(/\/(?:[^/\n]|\\.)+\/[gimsuy]*/g) ?? []).length;
  const replyCount = (text.match(/reply:\s*['"`]|say\(|answer\(/g) ?? []).length;
  patterns += patternCount;
  replies += replyCount;
  console.log(`${patternCount}\tpatterns\t${replyCount}\treplies\t${file}\t${note}`);
}
console.log(`${patterns}\tpatterns\t${replies}\treplies\ttotal`);
const modelPath = readFileSync('apps/health-web/src/conversation-runtime.ts', 'utf8');
if (/DATE_RE|FOOD_RE|WEIGHT_TREND_RE/.test(modelPath)) {
  console.error('The chat path still decides intent with a text rule.');
  process.exit(1);
}
