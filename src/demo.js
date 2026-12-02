import { runTask } from './engine.js';
import { DemoModel, demoInput } from './demo-model.js';
const model = new DemoModel();
const result = await runTask(demoInput, model);
console.log(JSON.stringify({ demo: 'Scripted fixture; no model API was called', ...result, specialistAttempts: Object.fromEntries(model.attempts) }, null, 2));
if (result.status !== 'completed') process.exitCode = 1;
